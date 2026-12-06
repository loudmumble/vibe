import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import log from 'electron-log';
import type { Skill, SkillFrontmatter, SkillDiagnostic, LoadSkillsResult } from './types';
import { BUILTIN_SKILLS } from './builtin-skills';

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

  // ── Discovery ───────────────────────────────────────────────────────────

  /**
   * Scan a directory for SKILL.md files (in subdirectories) and
   * root-level .md files. Returns loaded skills and diagnostics.
   *
   * Directory structure:
   *   dir/my-skill/SKILL.md  → name = "my-skill"
   *   dir/quick-ref.md       → name = "quick-ref" (root file)
   */
  loadFromDir(dir: string, source: 'user' | 'project' | 'path' | 'builtin'): LoadSkillsResult {
    const skills: Skill[] = [];
    const diagnostics: SkillDiagnostic[] = [];

    if (!fs.existsSync(dir)) {
      return { skills, diagnostics };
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

      // Resolve symlinks
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stats = fs.statSync(fullPath);
          isDir = stats.isDirectory();
          isFile = stats.isFile();
        } catch (_e: unknown) {
          continue; // Broken symlink
        }
      }

      if (isDir) {
        // Look for SKILL.md inside the subdirectory (recursive)
        const subResult = this.loadSkillsFromSubdir(fullPath, source);
        skills.push(...subResult.skills);
        diagnostics.push(...subResult.diagnostics);
      } else if (isFile && entry.name.endsWith('.md')) {
        // Root-level .md file → treat as skill
        const result = this.loadSkillFromFile(fullPath, source);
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
   * Register the 4 built-in skills (git-master, frontend-ui-ux, dev-browser, agent-browser).
   * These are embedded in the binary and always available without filesystem discovery.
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

    log.info(`[SkillRegistry] Loaded ${skills.length} built-in skills`);
    return { skills, diagnostics };
  }

  /**
   * Load skills from default directories:
   *   1. Built-in skills (embedded in app)
   *   2. ~/.vibe/skills/   (user)
   *   3. {cwd}/.vibe/skills/ (project)
   *
   * User/project skills can override built-in skills by using the same name.
   */
  loadDefaults(cwd: string): LoadSkillsResult {
    const allSkills: Skill[] = [];
    const allDiagnostics: SkillDiagnostic[] = [];

    // Built-in skills (always available)
    const builtinResult = this.loadBuiltins();
    allSkills.push(...builtinResult.skills);
    allDiagnostics.push(...builtinResult.diagnostics);

    // User skills
    const userDir = path.join(os.homedir(), CONFIG_DIR_NAME, 'skills');
    const userResult = this.loadFromDir(userDir, 'user');
    allSkills.push(...userResult.skills);
    allDiagnostics.push(...userResult.diagnostics);

    // Project skills
    const projectDir = path.resolve(cwd, CONFIG_DIR_NAME, 'skills');
    const projectResult = this.loadFromDir(projectDir, 'project');
    allSkills.push(...projectResult.skills);
    allDiagnostics.push(...projectResult.diagnostics);

    log.info(`[SkillRegistry] Loaded ${allSkills.length} skills from defaults (${builtinResult.skills.length} built-in)`);
    return { skills: allSkills, diagnostics: allDiagnostics };
  }

  // ── Registry ────────────────────────────────────────────────────────────

  get(name: string): Skill | undefined {
    return this.skills.get(name);
  }

  list(): Skill[] {
    return Array.from(this.skills.values());
  }

  /**
   * Read skill content for a registered skill.
   * Built-in skills return their embedded content directly.
   * File-based skills read from disk.
   */
  getContent(name: string): string | undefined {
    const skill = this.skills.get(name);
    if (!skill) return undefined;

    // Built-in skills have content embedded — no file read needed
    if (skill.source === 'builtin') {
      return skill.content;
    }

    try {
      return fs.readFileSync(skill.filePath, 'utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[SkillRegistry] Failed to read skill "${name}": ${msg}`);
      return undefined;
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
      'Use the read tool to load a skill\'s file when the task matches its description.',
      'When a skill file references a relative path, resolve it against the skill directory.',
      '',
      '<available_skills>',
    ];

    for (const skill of visibleSkills) {
      lines.push('  <skill>');
      lines.push(`    <name>${escapeXml(skill.name)}</name>`);
      lines.push(`    <description>${escapeXml(skill.description)}</description>`);
      lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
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
      if (entry.isSymbolicLink()) {
        try {
          const stats = fs.statSync(fullPath);
          isDir = stats.isDirectory();
          isFile = stats.isFile();
        } catch (_e: unknown) {
          continue;
        }
      }

      if (isFile && entry.name === 'SKILL.md') {
        const result = this.loadSkillFromFile(fullPath, source);
        if (result.skill) {
          skills.push(result.skill);
        }
        diagnostics.push(...result.diagnostics);
      } else if (isDir) {
        const subResult = this.loadSkillsFromSubdir(fullPath, source);
        skills.push(...subResult.skills);
        diagnostics.push(...subResult.diagnostics);
      }
    }

    return { skills, diagnostics };
  }

  /**
   * Load a single skill from a .md file. Parses frontmatter for name,
   * description, and disable-model-invocation flag.
   */
  private loadSkillFromFile(
    filePath: string,
    source: 'user' | 'project' | 'path' | 'builtin',
  ): { skill: Skill | null; diagnostics: SkillDiagnostic[] } {
    const diagnostics: SkillDiagnostic[] = [];

    let rawContent: string;
    try {
      rawContent = fs.readFileSync(filePath, 'utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.push({ type: 'error', message: msg, path: filePath });
      return { skill: null, diagnostics };
    }

    const parsed = parseFrontmatter(rawContent);
    const fm: SkillFrontmatter = {
      name: typeof parsed.frontmatter.name === 'string' ? parsed.frontmatter.name : undefined,
      description: typeof parsed.frontmatter.description === 'string' ? parsed.frontmatter.description : undefined,
      'disable-model-invocation': parsed.frontmatter['disable-model-invocation'] === true,
    };
    const body = parsed.body;
    const skillDir = path.dirname(filePath);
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

    return {
      skill: {
        name,
        description: fm.description,
        filePath,
        baseDir: skillDir,
        source,
        disableModelInvocation: fm['disable-model-invocation'] === true,
        content: body,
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
