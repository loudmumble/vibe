import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import log from 'electron-log';
import type { Skill, SkillCategory, SkillFrontmatter, SkillDiagnostic, LoadSkillsResult } from './types';
import { BUILTIN_SKILLS } from './builtin-skills';
import { enumerateSkillResources, isPathWithinRoot, resolveBundledSkillsDir } from './bundled-skills-loader';

const VALID_CATEGORIES = new Set<SkillCategory>(['builtin', 'speckit', 'icm', 'design', 'review', 'git', 'custom']);

function parseAliases(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!cleaned) return undefined;
  const parts = cleaned
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, '').toLowerCase())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function findRepoRootForJail(startDir: string): string {
  let realStart: string;
  try {
    realStart = fs.realpathSync(path.resolve(startDir));
  } catch {
    return path.resolve(startDir);
  }
  let current = realStart;
  for (;;) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) return current;
    } catch {
      // ignore
    }
    const parent = path.dirname(current);
    if (parent === current) return realStart;
    current = parent;
  }
}

// ─── Constants ──────────────────────────────────────────────────────────────

const CONFIG_DIR_NAME = '.vibe';
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;

// ─── Frontmatter parser ─────────────────────────────────────────────────────

interface ParsedFrontmatter {
  frontmatter: Record<string, unknown>;
  body: string;
}

/**
 * Parse YAML frontmatter from a markdown file.
 * Splits on '---' delimiters and extracts simple key: value pairs.
 * Does NOT use a full YAML parser — supports flat string/boolean values only.
 */
function parseFrontmatter(content: string): ParsedFrontmatter {
  const lines = content.split(/\r?\n/);

  // Must start with ---
  if (lines[0]?.trim() !== '---') {
    return { frontmatter: {}, body: content };
  }

  // Find closing ---
  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIndex = i;
      break;
    }
  }

  if (endIndex === -1) {
    return { frontmatter: {}, body: content };
  }

  // Parse the frontmatter block
  const fmLines = lines.slice(1, endIndex);
  const fm: Record<string, unknown> = {};

  for (const line of fmLines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;

    const key = line.slice(0, colonIdx).trim();
    let value: unknown = line.slice(colonIdx + 1).trim();

    // Strip surrounding quotes
    if (typeof value === 'string' && value.length >= 2) {
      const first = value.charAt(0);
      const last = value.charAt(value.length - 1);
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }

    // Boolean coercion
    if (value === 'true') value = true;
    else if (value === 'false') value = false;

    fm[key] = value;
  }

  const body = lines.slice(endIndex + 1).join('\n');
  return { frontmatter: fm, body };
}

// ─── Validation ─────────────────────────────────────────────────────────────

function validateName(name: string): string[] {
  const errors: string[] = [];

  if (name.length > MAX_NAME_LENGTH) {
    errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
  }

  if (!/^[a-z0-9-]+$/.test(name)) {
    errors.push('name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)');
  }

  if (name.startsWith('-') || name.endsWith('-')) {
    errors.push('name must not start or end with a hyphen');
  }

  if (name.includes('--')) {
    errors.push('name must not contain consecutive hyphens');
  }

  return errors;
}

function validateDescription(description: string | undefined): string[] {
  const errors: string[] = [];

  if (!description || description.trim() === '') {
    errors.push('description is required');
  } else if (description.length > MAX_DESCRIPTION_LENGTH) {
    errors.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`);
  }

  return errors;
}

// ─── SkillRegistry ──────────────────────────────────────────────────────────

export class SkillRegistry {
  private skills: Map<string, Skill> = new Map();
  /** Canonical working directory passed to loadDefaults(), if any. */
  private loadedCwd: string | null = null;

  getLoadedCwd(): string | null {
    return this.loadedCwd;
  }

  // ── Discovery ───────────────────────────────────────────────────────────

  /**
   * Scan a directory for SKILL.md files (in subdirectories) and
   * root-level .md files. Returns loaded skills and diagnostics.
   *
   * Directory structure:
   *   dir/my-skill/SKILL.md  → name = "my-skill"
   *   dir/quick-ref.md       → name = "quick-ref" (root file)
   */
  loadFromDir(
    dir: string,
    source: 'user' | 'project' | 'path' | 'builtin',
    jailRoot?: string,
  ): LoadSkillsResult {
    const skills: Skill[] = [];
    const diagnostics: SkillDiagnostic[] = [];

    if (!fs.existsSync(dir)) {
      return { skills, diagnostics };
    }

    let realJailRoot: string | undefined;
    if (jailRoot) {
      try {
        realJailRoot = fs.realpathSync(path.resolve(jailRoot));
      } catch {
        return { skills, diagnostics };
      }
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.push({ type: 'error', message: msg, path: dir });
      return { skills, diagnostics };
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }

      const fullPath = path.join(dir, entry.name);

      // Resolve symlinks and enforce jailRoot if set
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink() || realJailRoot) {
        try {
          const realTarget = fs.realpathSync(fullPath);
          if (realJailRoot && !isPathWithinRoot(realTarget, realJailRoot)) {
            diagnostics.push({
              type: 'warning',
              message: `Skipped skill entry escaping workspace root: ${fullPath}`,
              path: fullPath,
            });
            continue;
          }
          const stats = fs.statSync(realTarget);
          isDir = stats.isDirectory();
          isFile = stats.isFile();
        } catch (_e: unknown) {
          continue; // Broken symlink
        }
      }

      if (isDir) {
        // Look for SKILL.md inside the subdirectory (recursive)
        const subResult = this.loadSkillsFromSubdir(fullPath, source, realJailRoot);
        skills.push(...subResult.skills);
        diagnostics.push(...subResult.diagnostics);
      } else if (isFile && entry.name.endsWith('.md')) {
        // Root-level .md file → treat as skill
        const result = this.loadSkillFromFile(fullPath, source, realJailRoot);
        if (result.skill) {
          skills.push(result.skill);
        }
        diagnostics.push(...result.diagnostics);
      }
    }

    // Register all loaded skills — user/project skills override builtins (last-wins)
    for (const skill of skills) {
      const existing = this.skills.get(skill.name);
      if (existing && existing.source !== 'builtin' && skill.source === 'builtin') {
        // Don't let a builtin overwrite a user/project skill
        diagnostics.push({
          type: 'collision',
          message: `Builtin skill "${skill.name}" skipped — overridden by ${existing.source} skill at ${existing.filePath}`,
          path: skill.filePath,
        });
      } else {
        if (existing) {
          diagnostics.push({
            type: 'collision',
            message: `Skill "${skill.name}" overridden by ${skill.source} skill from ${skill.filePath}`,
            path: skill.filePath,
          });
        }
        this.skills.set(skill.name, skill);
      }
    }

    return { skills, diagnostics };
  }

  /**
   * Register the embedded built-in skills plus bundled multi-file skills in resources/skills/.
   * Loaded first so user/project skills can override them by name.
   */
  loadBuiltins(): LoadSkillsResult {
    const skills: Skill[] = [];
    const diagnostics: SkillDiagnostic[] = [];

    for (const builtinDef of BUILTIN_SKILLS) {
      const skill: Skill = {
        ...builtinDef,
        filePath: `<builtin:${builtinDef.name}>`,
        baseDir: '',
        category: builtinDef.category ?? 'builtin',
      };

      if (!this.skills.has(skill.name)) {
        this.skills.set(skill.name, skill);
        skills.push(skill);
      } else {
        diagnostics.push({
          type: 'collision',
          message: `Built-in skill "${skill.name}" already registered — skipping`,
          path: skill.filePath,
        });
      }
    }

    // Load bundled multi-file skill packs from resources/skills/ (e.g. icm-architect, AgentsInTheCloud suite)
    const bundledDir = resolveBundledSkillsDir();
    if (bundledDir) {
      const bundledResult = this.loadFromDir(bundledDir, 'builtin', bundledDir);
      skills.push(...bundledResult.skills);
      diagnostics.push(...bundledResult.diagnostics);
    }

    log.info(`[SkillRegistry] Loaded ${skills.length} built-in/bundled skills`);
    return { skills, diagnostics };
  }

  /**
   * Load skills from default directories (lowest → highest precedence):
   *   1. Embedded & bundled built-in skills (`resources/skills/`)
   *   2. `~/.agents/skills/` (user, cross-agent standard)
   *   3. `~/.vibe/skills/`   (user)
   *   4. `{cwd}/.agents/skills/` (project, repo-root jailed)
   *   5. `{cwd}/.vibe/skills/`   (project, repo-root jailed)
   *
   * User/project skills can override built-in skills by using the same name.
   */
  loadDefaults(cwd: string): LoadSkillsResult {
    const allSkills: Skill[] = [];
    const allDiagnostics: SkillDiagnostic[] = [];
    if (cwd) {
      try {
        this.loadedCwd = fs.realpathSync(path.resolve(cwd));
      } catch {
        this.loadedCwd = path.resolve(cwd);
      }
    } else {
      this.loadedCwd = null;
    }

    // 1. Built-in & bundled skills
    const builtinResult = this.loadBuiltins();
    allSkills.push(...builtinResult.skills);
    allDiagnostics.push(...builtinResult.diagnostics);

    // 2. Cross-agent user skills (~/.agents/skills)
    const agentsUserDir = path.join(os.homedir(), '.agents', 'skills');
    const agentsUserResult = this.loadFromDir(agentsUserDir, 'user');
    allSkills.push(...agentsUserResult.skills);
    allDiagnostics.push(...agentsUserResult.diagnostics);

    // 3. Vibe user skills (~/.vibe/skills)
    const userDir = path.join(os.homedir(), CONFIG_DIR_NAME, 'skills');
    const userResult = this.loadFromDir(userDir, 'user');
    allSkills.push(...userResult.skills);
    allDiagnostics.push(...userResult.diagnostics);

    // 4-5. Project skills (jailed to git repo root or cwd)
    if (cwd) {
      const jailRoot = findRepoRootForJail(cwd);

      const agentsProjectDir = path.resolve(cwd, '.agents', 'skills');
      const agentsProjectResult = this.loadFromDir(agentsProjectDir, 'project', jailRoot);
      allSkills.push(...agentsProjectResult.skills);
      allDiagnostics.push(...agentsProjectResult.diagnostics);

      const projectDir = path.resolve(cwd, CONFIG_DIR_NAME, 'skills');
      const projectResult = this.loadFromDir(projectDir, 'project', jailRoot);
      allSkills.push(...projectResult.skills);
      allDiagnostics.push(...projectResult.diagnostics);
    }

    log.info(
      `[SkillRegistry] Loaded ${this.skills.size} skills (${builtinResult.skills.length} built-in/bundled)`,
    );
    return { skills: allSkills, diagnostics: allDiagnostics };
  }

  // ── Registry ────────────────────────────────────────────────────────────

  get(name: string): Skill | undefined {
    return this.skills.get(name);
  }

  /**
   * Look up a skill by exact name or any declared alias (case-insensitive).
   */
  getByNameOrAlias(nameOrAlias: string): Skill | undefined {
    const direct = this.skills.get(nameOrAlias);
    if (direct) return direct;
    const lowered = nameOrAlias.toLowerCase();
    const directLower = this.skills.get(lowered);
    if (directLower) return directLower;
    for (const skill of this.skills.values()) {
      if (skill.aliases?.includes(lowered)) {
        return skill;
      }
    }
    return undefined;
  }

  list(): Skill[] {
    return Array.from(this.skills.values());
  }

  /**
   * Read skill content for a registered skill.
   * Built-in/bundled skills return their loaded body directly.
   * Disk user/project skills re-read from disk to pick up live edits.
   */
  getContent(name: string): string | undefined {
    const skill = this.getByNameOrAlias(name);
    if (!skill) return undefined;

    if (skill.source === 'builtin') {
      return skill.content;
    }

    if (!skill.baseDir || !skill.realBaseDir) {
      return skill.content;
    }

    try {
      const currentRealBase = fs.realpathSync(skill.baseDir);
      if (currentRealBase !== skill.realBaseDir) {
        log.warn(`[SkillRegistry] Refusing live read for skill "${name}": directory changed since discovery`);
        return undefined;
      }
      const realFilePath = fs.realpathSync(skill.filePath);
      if (!isPathWithinRoot(realFilePath, skill.realBaseDir)) {
        log.warn(`[SkillRegistry] Refusing live read for skill "${name}": file escaped canonical skill root`);
        return undefined;
      }
      const raw = fs.readFileSync(realFilePath, 'utf-8');
      return parseFrontmatter(raw).body;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[SkillRegistry] Failed to read skill "${name}": ${msg}`);
      return skill.content;
    }
  }

  /**
   * Safely read a file inside a registered skill's canonical `realBaseDir`
   * (including its primary `SKILL.md` and companion resources).
   * Rejects absolute paths, traversal segments, directory symlink swaps after
   * discovery, and file symlinks escaping `realBaseDir`.
   */
  readResource(
    skillName: string,
    relativePath: string,
    maxBytes = 64 * 1024,
  ): { ok: true; content: string; truncated: boolean } | { ok: false; error: string } {
    const skill = this.getByNameOrAlias(skillName);
    if (!skill) {
      return { ok: false, error: `Unknown skill "${skillName}".` };
    }
    if (!skill.baseDir || !skill.realBaseDir) {
      return { ok: false, error: `Skill "${skill.name}" has no companion resource directory.` };
    }
    if (!relativePath || relativePath.includes('\0') || path.isAbsolute(relativePath)) {
      return { ok: false, error: `Invalid resource path "${relativePath}".` };
    }
    const normalizedSegments = relativePath.replace(/\\/g, '/').split('/');
    if (normalizedSegments.some((seg) => seg === '..')) {
      return { ok: false, error: `Path traversal is not allowed in resource path "${relativePath}".` };
    }

    const pinnedRealBase = skill.realBaseDir;
    let currentRealBase: string;
    try {
      currentRealBase = fs.realpathSync(skill.baseDir);
    } catch {
      return { ok: false, error: `Skill directory for "${skill.name}" is unavailable.` };
    }
    if (currentRealBase !== pinnedRealBase) {
      return {
        ok: false,
        error: `Skill directory for "${skill.name}" changed or was replaced since discovery; refusing read.`,
      };
    }

    const candidate = path.resolve(pinnedRealBase, relativePath);
    let realTarget: string;
    let stat: fs.Stats;
    try {
      realTarget = fs.realpathSync(candidate);
      stat = fs.statSync(realTarget);
    } catch {
      return { ok: false, error: `Resource "${relativePath}" not found in skill "${skill.name}".` };
    }

    if (!isPathWithinRoot(realTarget, pinnedRealBase)) {
      return { ok: false, error: `Resource "${relativePath}" escapes skill "${skill.name}" directory.` };
    }
    if (!stat.isFile()) {
      return { ok: false, error: `Resource "${relativePath}" is not a regular file.` };
    }

    try {
      const fd = fs.openSync(realTarget, 'r');
      try {
        const readLen = Math.min(stat.size, maxBytes + 1);
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
        const truncated = bytesRead > maxBytes;
        const slice = truncated ? buf.subarray(0, maxBytes) : buf.subarray(0, bytesRead);
        return {
          ok: true,
          content: slice.toString('utf-8'),
          truncated,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Failed to read resource "${relativePath}": ${msg}` };
    }
  }

  // ── System prompt injection ─────────────────────────────────────────────

  /**
   * Format all registered skills as XML for injection into agent system prompts.
   * Skills with disableModelInvocation=true are excluded.
   */
  formatForPrompt(): string {
    const visibleSkills = this.list().filter((s) => !s.disableModelInvocation);

    if (visibleSkills.length === 0) {
      return '';
    }

    const lines = [
      '\n\nThe following skills provide specialized instructions for specific tasks.',
      'To load a bundled or directory-backed skill\'s instructions, call `read_skill_resource(skill="<name>", path="SKILL.md")` (never call `read_file` on bundled paths outside the workspace).',
      'Use `read_skill_resource(skill="<name>", path="<resource>")` to load companion references, templates, and scripts listed under `<resources>`.',
      'For workspace-local disk skills inside the current project, you may use either `read_skill_resource` or `read_file`.',
      '',
      '<available_skills>',
    ];

    for (const skill of visibleSkills) {
      lines.push('  <skill>');
      lines.push(`    <name>${escapeXml(skill.name)}</name>`);
      lines.push(`    <description>${escapeXml(skill.description)}</description>`);
      if (skill.source === 'builtin' && skill.baseDir) {
        lines.push(`    <location>read_skill_resource(skill="${escapeXml(skill.name)}", path="SKILL.md")</location>`);
      } else {
        lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
      }
      if (skill.resources && skill.resources.length > 0) {
        lines.push(`    <resources>${escapeXml(skill.resources.slice(0, 20).join(', '))}</resources>`);
      }
      lines.push('  </skill>');
    }

    lines.push('</available_skills>');
    return lines.join('\n');
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  /**
   * Recursively scan a subdirectory for SKILL.md files.
   */
  private loadSkillsFromSubdir(
    dir: string,
    source: 'user' | 'project' | 'path' | 'builtin',
    realJailRoot?: string,
  ): LoadSkillsResult {
    const skills: Skill[] = [];
    const diagnostics: SkillDiagnostic[] = [];

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_e: unknown) {
      return { skills, diagnostics };
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }

      const fullPath = path.join(dir, entry.name);

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink() || realJailRoot) {
        try {
          const realTarget = fs.realpathSync(fullPath);
          if (realJailRoot && !isPathWithinRoot(realTarget, realJailRoot)) {
            diagnostics.push({
              type: 'warning',
              message: `Skipped skill entry escaping workspace root: ${fullPath}`,
              path: fullPath,
            });
            continue;
          }
          const stats = fs.statSync(realTarget);
          isDir = stats.isDirectory();
          isFile = stats.isFile();
        } catch (_e: unknown) {
          continue;
        }
      }

      if (isFile && entry.name === 'SKILL.md') {
        const result = this.loadSkillFromFile(fullPath, source, realJailRoot);
        if (result.skill) {
          skills.push(result.skill);
        }
        diagnostics.push(...result.diagnostics);
      } else if (isDir) {
        const subResult = this.loadSkillsFromSubdir(fullPath, source, realJailRoot);
        skills.push(...subResult.skills);
        diagnostics.push(...subResult.diagnostics);
      }
    }

    return { skills, diagnostics };
  }

  /**
   * Load a single skill from a .md file. Parses frontmatter for name,
   * description, disable-model-invocation, category, composer-button, hotkey, and aliases.
   */
  private loadSkillFromFile(
    filePath: string,
    source: 'user' | 'project' | 'path' | 'builtin',
    realJailRoot?: string,
  ): { skill: Skill | null; diagnostics: SkillDiagnostic[] } {
    const diagnostics: SkillDiagnostic[] = [];

    if (realJailRoot) {
      try {
        const realFile = fs.realpathSync(filePath);
        if (!isPathWithinRoot(realFile, realJailRoot)) {
          diagnostics.push({
            type: 'warning',
            message: `Skipped skill file escaping workspace root: ${filePath}`,
            path: filePath,
          });
          return { skill: null, diagnostics };
        }
      } catch {
        return { skill: null, diagnostics };
      }
    }

    let rawContent: string;
    try {
      rawContent = fs.readFileSync(filePath, 'utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.push({ type: 'error', message: msg, path: filePath });
      return { skill: null, diagnostics };
    }

    const parsed = parseFrontmatter(rawContent);
    const rawCat = typeof parsed.frontmatter.category === 'string' ? parsed.frontmatter.category.trim().toLowerCase() : '';
    const category = VALID_CATEGORIES.has(rawCat as SkillCategory) ? (rawCat as SkillCategory) : undefined;
    const fm: SkillFrontmatter = {
      name: typeof parsed.frontmatter.name === 'string' ? parsed.frontmatter.name : undefined,
      description: typeof parsed.frontmatter.description === 'string' ? parsed.frontmatter.description : undefined,
      'disable-model-invocation': parsed.frontmatter['disable-model-invocation'] === true,
      category,
      'composer-button': parsed.frontmatter['composer-button'] === true,
      hotkey: typeof parsed.frontmatter.hotkey === 'string' ? parsed.frontmatter.hotkey.trim() : undefined,
      aliases: parseAliases(parsed.frontmatter.aliases),
    };
    const body = parsed.body;
    const skillDir = path.dirname(filePath);
    let realBaseDir: string | undefined;
    try {
      realBaseDir = fs.realpathSync(skillDir);
    } catch {
      return { skill: null, diagnostics };
    }
    const parentDirName = path.basename(skillDir);
    const fileName = path.basename(filePath, '.md');

    // Determine name: frontmatter > parent dir (for SKILL.md) > filename (for root .md)
    const isSkillMd = path.basename(filePath) === 'SKILL.md';
    const name = fm.name ?? (isSkillMd ? parentDirName : fileName.toLowerCase());

    // Validate
    const nameErrors = validateName(name);
    for (const error of nameErrors) {
      diagnostics.push({ type: 'warning', message: error, path: filePath });
    }

    const descErrors = validateDescription(fm.description);
    for (const error of descErrors) {
      diagnostics.push({ type: 'warning', message: error, path: filePath });
    }

    if (!fm.description || fm.description.trim() === '') {
      return { skill: null, diagnostics };
    }

    const resources = isSkillMd ? enumerateSkillResources(realBaseDir) : [];

    return {
      skill: {
        name,
        description: fm.description,
        filePath,
        baseDir: skillDir,
        realBaseDir,
        source,
        disableModelInvocation: fm['disable-model-invocation'] === true,
        content: body,
        category: fm.category ?? (source === 'builtin' ? 'builtin' : 'custom'),
        composerButton: fm['composer-button'] || undefined,
        hotkey: fm.hotkey || undefined,
        aliases: fm.aliases,
        resources: resources.length > 0 ? resources : undefined,
      },
      diagnostics,
    };
  }
}

// ─── Utility ────────────────────────────────────────────────────────────────

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
