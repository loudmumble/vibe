import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import log from 'electron-log';
import type { PromptTemplate, SkillCategory } from './types';
import { isPathWithinRoot } from './bundled-skills-loader';

// ─── Constants ──────────────────────────────────────────────────────────────

const CONFIG_DIR_NAME = '.vibe';
const AGENTS_DIR_NAME = '.agents';
const VALID_CATEGORIES = new Set<SkillCategory>(['builtin', 'speckit', 'icm', 'design', 'review', 'git', 'custom']);

function parseAliases(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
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

// ─── Frontmatter parser ─────────────────────────────────────────────────────

interface ParsedFrontmatter {
  frontmatter: Record<string, string>;
  body: string;
}

/**
 * Parse YAML frontmatter from a markdown file.
 * Splits on '---' delimiters and extracts simple key: value pairs.
 */
function parseFrontmatter(content: string): ParsedFrontmatter {
  const lines = content.split(/\r?\n/);

  if (lines[0]?.trim() !== '---') {
    return { frontmatter: {}, body: content };
  }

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

  const fmLines = lines.slice(1, endIndex);
  const fm: Record<string, string> = {};

  for (const line of fmLines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;

    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();

    // Strip surrounding quotes
    if (value.length >= 2) {
      const first = value.charAt(0);
      const last = value.charAt(value.length - 1);
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }

    fm[key] = value;
  }

  const body = lines.slice(endIndex + 1).join('\n');
  return { frontmatter: fm, body };
}

// ─── Argument parsing ───────────────────────────────────────────────────────

/**
 * Parse command arguments respecting quoted strings (bash-style).
 * "hello world" → single arg, unquoted splits on whitespace.
 */
export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = [];
  let current = '';
  let inQuote: string | null = null;

  for (let i = 0; i < argsString.length; i++) {
    const char = argsString[i];

    if (inQuote) {
      if (char === inQuote) {
        inQuote = null;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      inQuote = char;
    } else if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (current) {
        args.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }

  if (current) {
    args.push(current);
  }

  return args;
}

// ─── Argument substitution ──────────────────────────────────────────────────

/**
 * Substitute argument placeholders in template content.
 *
 * Supports:
 *   $1, $2, ...         Positional args (1-indexed)
 *   $@ and $ARGUMENTS   All args joined by space
 *   ${@:N}              Args from Nth position onward (1-indexed)
 *   ${@:N:L}            L args starting from Nth position
 *
 * Argument values containing placeholder patterns are NOT recursively substituted.
 */
export function substituteArgs(content: string, args: string[]): string {
  let result = content;

  // Replace $1, $2, etc. FIRST (before wildcards to prevent recursive substitution)
  result = result.replace(/\$(\d+)/g, (_, num) => {
    const index = parseInt(num, 10) - 1;
    return args[index] ?? '';
  });

  // Replace ${@:start} and ${@:start:length} (bash-style slicing)
  result = result.replace(/\$\{@:(\d+)(?::(\d+))?\}/g, (_, startStr, lengthStr) => {
    let start = parseInt(startStr, 10) - 1; // Convert to 0-indexed
    if (start < 0) start = 0;

    if (lengthStr) {
      const length = parseInt(lengthStr, 10);
      return args.slice(start, start + length).join(' ');
    }
    return args.slice(start).join(' ');
  });

  const allArgs = args.join(' ');

  // Replace $ARGUMENTS with all args
  result = result.replace(/\$ARGUMENTS/g, allArgs);

  // Replace $@ with all args
  result = result.replace(/\$@/g, allArgs);

  return result;
}

// ─── PromptTemplateRegistry ─────────────────────────────────────────────────

export class PromptTemplateRegistry {
  private templates: Map<string, PromptTemplate> = new Map();

  // ── Loading ─────────────────────────────────────────────────────────────

  /**
   * Scan a directory for .md files (non-recursive) and load them
   * as prompt templates. Returns loaded templates.
   */
  loadFromDir(dir: string, source: 'user' | 'project', jailRoot?: string): PromptTemplate[] {
    const loaded: PromptTemplate[] = [];

    if (!fs.existsSync(dir)) {
      return loaded;
    }

    let realJailRoot: string | undefined;
    if (jailRoot) {
      try {
        realJailRoot = fs.realpathSync(path.resolve(jailRoot));
      } catch {
        return loaded;
      }
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[PromptTemplateRegistry] Failed to read directory ${dir}: ${msg}`);
      return loaded;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      // Resolve symlinks and enforce jailRoot if set
      let isFile = entry.isFile();
      if (entry.isSymbolicLink() || realJailRoot) {
        try {
          const realTarget = fs.realpathSync(fullPath);
          if (realJailRoot && !isPathWithinRoot(realTarget, realJailRoot)) {
            continue;
          }
          const stats = fs.statSync(realTarget);
          isFile = stats.isFile();
        } catch (_e: unknown) {
          continue; // Broken symlink
        }
      }

      if (isFile && entry.name.endsWith('.md')) {
        const template = this.loadTemplateFromFile(fullPath, source);
        if (template) {
          loaded.push(template);
          // Project/user overrides earlier builtin; otherwise first-wins within same precedence
          const existing = this.templates.get(template.name);
          if (!existing || existing.source === 'builtin' || (existing.source === 'user' && source === 'project')) {
            this.templates.set(template.name, template);
            // If this custom template claims `plan` as an alias, drop the newly added
            // built-in `plan` template so existing custom aliases keep working without
            // disturbing pre-existing guarded built-ins like `/land`.
            if (template.aliases?.includes('plan')) {
              for (const [key, candidate] of this.templates.entries()) {
                if (candidate.source === 'builtin' && key.toLowerCase() === 'plan') {
                  this.templates.delete(key);
                }
              }
            }
          }
        }
      }
    }

    return loaded;
  }

  /**
   * Load templates from default directories:
   *   ~/.vibe/prompts/     (user)
   *   ~/.agents/prompts/   (user, cross-agent)
   *   {cwd}/.vibe/prompts/ (project, repo-root jailed)
   *   {cwd}/.agents/prompts/ (project, repo-root jailed)
   */
  loadDefaults(cwd: string): PromptTemplate[] {
    const allTemplates: PromptTemplate[] = [];

    // User templates (.vibe first, then .agents)
    const userDir = path.join(os.homedir(), CONFIG_DIR_NAME, 'prompts');
    allTemplates.push(...this.loadFromDir(userDir, 'user'));
    const agentsUserDir = path.join(os.homedir(), AGENTS_DIR_NAME, 'prompts');
    allTemplates.push(...this.loadFromDir(agentsUserDir, 'user'));

    // Project templates (jailed to repo root or cwd)
    if (cwd) {
      const jailRoot = findRepoRootForJail(cwd);
      const projectDir = path.resolve(cwd, CONFIG_DIR_NAME, 'prompts');
      allTemplates.push(...this.loadFromDir(projectDir, 'project', jailRoot));
      const agentsProjectDir = path.resolve(cwd, AGENTS_DIR_NAME, 'prompts');
      allTemplates.push(...this.loadFromDir(agentsProjectDir, 'project', jailRoot));
    }

    log.info(`[PromptTemplateRegistry] Loaded ${allTemplates.length} prompt templates`);
    return allTemplates;
  }

  // ── Registry ────────────────────────────────────────────────────────────

  get(name: string): PromptTemplate | undefined {
    return this.templates.get(name);
  }

  getByNameOrAlias(nameOrAlias: string): PromptTemplate | undefined {
    const direct = this.templates.get(nameOrAlias);
    if (direct) return direct;
    const lowered = nameOrAlias.toLowerCase();
    const directLower = this.templates.get(lowered);
    if (directLower) return directLower;
    for (const template of this.templates.values()) {
      if (template.name.toLowerCase() === lowered) {
        return template;
      }
    }
    for (const template of this.templates.values()) {
      if (template.aliases?.includes(lowered)) {
        return template;
      }
    }
    return undefined;
  }

  list(): PromptTemplate[] {
    return Array.from(this.templates.values());
  }

  registerBuiltIn(template: PromptTemplate): void {
    const loweredName = template.name.toLowerCase();
    if (this.templates.has(template.name)) return;
    for (const existing of this.templates.values()) {
      if (existing.name.toLowerCase() === loweredName) return;
      if (loweredName === 'plan' && existing.aliases?.includes('plan')) return;
    }
    this.templates.set(template.name, template);
  }

  loadSpecKitTemplates(): void {
    const specKitTemplates: PromptTemplate[] = [
      {
        name: 'speckit.specify',
        description: 'Create a structured spec from a feature description (Spec-Driven Development)',
        content: `You are executing the Spec-Driven Development "specify" workflow. Given the feature description: $ARGUMENTS

1. Create a git branch for this feature (NNN-feature-name format)
2. Generate a structured spec with:
   - User Stories prioritized as P1 (must-have), P2 (should-have), P3 (nice-to-have)
   - Each story has: independent test scenario, acceptance criteria (Given/When/Then)
   - Functional Requirements: FR-001 format with MUST/SHOULD/MAY verbs
   - Success Criteria: SC-001 format with measurable outcomes
   - Mark max 3 items as [NEEDS CLARIFICATION] instead of guessing
3. Save as spec.md in the project's .specify/specs/ directory
4. Generate a requirements checklist (CHK-001 format)

Do NOT implement anything. Spec only.`,
        source: 'builtin',
        category: 'speckit',
        filePath: 'built-in:speckit',
      },
      {
        name: 'speckit.clarify',
        description: 'Resolve ambiguities in the current spec through structured Q&A',
        content: `You are executing the Spec-Driven Development "clarify" workflow. $ARGUMENTS

1. Read the current spec.md in .specify/specs/
2. Scan for ambiguities across: scope boundaries, error handling, edge cases, data validation, performance, security, UX, integration, migration, monitoring
3. Ask max 5 sequential clarifying questions (one at a time, with your recommendation)
4. After each answer, update the spec.md incrementally
5. Add a ## Clarifications section with today's session

Do NOT plan or implement. Clarify only.`,
        source: 'builtin',
        category: 'speckit',
        filePath: 'built-in:speckit',
      },
      {
        name: 'speckit.plan',
        description: 'Generate implementation plan from spec (research, data model, API contracts)',
        content: `You are executing the Spec-Driven Development "plan" workflow. $ARGUMENTS

1. Read the spec.md and any clarifications
2. Phase 0 — Research: generate research.md resolving all technical unknowns
3. Phase 1 — Architecture:
   - data-model.md: entities, relationships, constraints
   - contracts/: API specs (OpenAPI/JSON Schema), event schemas
   - quickstart.md: validation scenarios to verify the plan works
4. Generate plan.md tying everything together with phased implementation approach
5. Check plan against project constitution (if .specify/memory/constitution.md exists)

Do NOT implement. Plan only.`,
        source: 'builtin',
        category: 'speckit',
        filePath: 'built-in:speckit',
      },
      {
        name: 'speckit.tasks',
        description: 'Break implementation plan into ordered, parallelizable tasks',
        content: `You are executing the Spec-Driven Development "tasks" workflow. $ARGUMENTS

1. Read plan.md, spec.md, data-model.md, and contracts/
2. Generate tasks.md with phases:
   - Phase 1: Setup (project scaffolding, dependencies)
   - Phase 2: Foundational (blocking — must complete before others)
   - Phase 3+: One phase per user story (P1 first, then P2, P3)
   - Final Phase: Polish (docs, cleanup, integration tests)
3. Task format: - [ ] T001 [P] [US1] Description with /path/to/file.ext
   - [P] = can run in parallel with adjacent [P] tasks
   - [US1] = links to user story in spec
4. Each phase has a Goal, Independent Test, and Checkpoint

Do NOT implement. Generate task list only.`,
        source: 'builtin',
        category: 'speckit',
        filePath: 'built-in:speckit',
      },
      {
        name: 'speckit.implement',
        description: 'Execute tasks from tasks.md phase by phase, marking checkboxes as complete',
        content: `You are executing the Spec-Driven Development "implement" workflow. $ARGUMENTS

1. Read tasks.md — this is your execution plan
2. Check checklists/ — if any checklist has unchecked items, STOP and ask the user
3. Execute tasks phase by phase:
   - Respect ordering: non-[P] tasks are sequential, [P] tasks can parallelize
   - After completing each task, mark it: - [x] T001 ...
   - At each phase checkpoint, verify the Independent Test passes
4. Follow the constitution principles (if they exist)
5. Write tests BEFORE implementation (TDD per constitution)

Implement now. Mark tasks complete as you go.`,
        source: 'builtin',
        category: 'speckit',
        filePath: 'built-in:speckit',
      },
      {
        name: 'speckit.constitution',
        description: 'Create or update project constitution with architectural principles',
        content: `You are executing the Spec-Driven Development "constitution" workflow. $ARGUMENTS

Create or update .specify/memory/constitution.md with the project's immutable architectural principles.

Include:
1. Core principles (e.g., TDD, simplicity, library-first, no premature optimization)
2. Technology constraints and decisions
3. Governance rules (what requires review, what can be auto-approved)
4. Version and ratification date

The constitution gates all future plans — nothing can violate it without amendment.`,
        source: 'builtin',
        category: 'speckit',
        filePath: 'built-in:speckit',
      },
    ];

    for (const t of specKitTemplates) {
      this.registerBuiltIn(t);
    }
    log.info('[PromptTemplateRegistry] Registered ' + specKitTemplates.length + ' Spec-Kit built-in templates');
  }

  loadIcmTemplates(): void {
    const icmTemplates: PromptTemplate[] = [
      {
        name: 'icm.build',
        description: 'Design and scaffold a new ICM (Interpretable Context Methodology) workspace',
        category: 'icm',
        source: 'builtin',
        filePath: 'built-in:icm',
        content: `You are executing the **ICM Architect — Build Mode** workflow. Goal: $ARGUMENTS

1. Load the bundled \`icm-architect\` reference guides as needed via \`read_skill_resource(skill="icm-architect", path="...")\` (available: \`references/core.md\`, \`references/forms.md\`, \`references/system-map.md\`, \`references/bundle-from-sources.md\`, and templates under \`assets/templates/\`).
2. Identify the best ICM form (Pipeline, Record library, Knowledge bundle, Context map, or System map) and confirm scope/questions before writing files if anything is ambiguous.
3. Build the five-layer hierarchy cleanly:
   - L0: small routing \`AGENTS.md\` (<60 lines)
   - L1: root \`CONTEXT.md\`
   - L2: numbered stage \`CONTEXT.md\` contracts (exact backticked Inputs split into working vs reference, Process, Outputs, and single Check)
   - L3: \`_templates/\`, \`_shared/\`, \`references/\`, and \`_tools/\` (install stdlib scripts via \`icm_install_tools\`)
   - L4: \`output/\`
4. Run \`icm_validate(mode="links")\` and perform the Walk Test to confirm zero broken links.`,
      },
      {
        name: 'icm.restructure',
        description: 'Safely migrate an existing folder, repository, or vault into ICM structure (7-step protocol)',
        category: 'icm',
        source: 'builtin',
        filePath: 'built-in:icm',
        content: `You are executing the **ICM Architect — Restructure Mode** workflow on: $ARGUMENTS

Follow the 7-step safe migration protocol strictly (load \`references/core.md\` and \`references/forms.md\` via \`read_skill_resource(skill="icm-architect", ...)\` as needed):
1. **Inventory**: inspect existing files, links, and folder roles without modifying anything yet.
2. **Identify hidden form**: determine whether this workspace is a Pipeline, Record library, Knowledge bundle, Context map, System map, or hybrid.
3. **Classify** every file/folder into: Catalog, Contract, Factory (references/templates/tools), Product (outputs/records), or Dead/Archive.
4. **Find referrers**: locate all relative links, imports, CI scripts, and docs pointing to files that would move.
5. **Propose & STOP for user approval**: present the complete move/rename map and wait for explicit user sign-off before moving or deleting anything.
6. **Copy-verify-remove** (only after approval): check for case-fold collisions, verify copies before removing originals, and install \`_tools/\` via \`icm_install_tools\`.
7. **Walk Test**: run \`icm_validate(mode="links")\` and verify L0 -> L1 -> L2 navigation.`,
      },
      {
        name: 'icm.walk-test',
        description: 'Run the ICM Walk Test: verify L0→L1→L2 routing, token scoping, and broken links',
        category: 'icm',
        source: 'builtin',
        filePath: 'built-in:icm',
        content: `Run an **ICM Walk Test** on the workspace (target: $ARGUMENTS).

1. Run \`icm_validate(mode="links")\` to check all markdown links, \`@AGENTS.md\` pointers, \`consumes:\`/\`produces:\` frontmatter, and \`## Inputs\` paths.
2. Walk from L0 (\`AGENTS.md\`) -> L1 (root \`CONTEXT.md\`) -> each L2 stage \`CONTEXT.md\` and verify:
   - \`AGENTS.md\` is concise (<60 lines) and strictly routes rather than storing content.
   - Each stage \`CONTEXT.md\` declares exact backticked Inputs, Process, Outputs, and a concrete \`## Check\`.
   - Factory assets (references/templates/tools) are cleanly separated from Product outputs.
   - Every stage loads only what it needs (<8,000 tokens).
3. Report a concise Pass/Fail scorecard with concrete fixes for any failing checks.`,
      },
      {
        name: 'icm.check-links',
        description: 'Validate all ICM relative links, @imports, consumes/produces, and Inputs paths',
        category: 'icm',
        source: 'builtin',
        filePath: 'built-in:icm',
        content: `Run \`icm_validate(mode="links")\` on the target directory ($ARGUMENTS, or current workspace if blank) and report every broken link or missing reference input along with recommended fixes.`,
      },
      {
        name: 'icm.viz',
        description: 'Generate the ICM link graph (.vibe/icm-graph.jsonl) and summarize workspace topology',
        category: 'icm',
        source: 'builtin',
        filePath: 'built-in:icm',
        content: `Run \`icm_validate(mode="graph")\` on the target directory ($ARGUMENTS, or current workspace if blank) to generate \`.vibe/icm-graph.jsonl\`. Summarize node/edge counts, orphan notes, and broken links, and tell the user they can open the offline interactive graph in the Workflows → ICM Architect panel.`,
      },
      {
        name: 'icm.index',
        description: 'Rebuild generated _index.md files across the ICM workspace using index.py',
        category: 'icm',
        source: 'builtin',
        filePath: 'built-in:icm',
        content: `Run \`icm_validate(mode="index")\` on the target directory ($ARGUMENTS, or current workspace if blank) to regenerate \`_index.md\` catalog files from frontmatter and headings, then summarize what changed.`,
      },
      {
        name: 'icm.check-quotes',
        description: 'Verify verbatim quotes against sources/raw/ and enforce _meta/keep-out.txt',
        category: 'icm',
        source: 'builtin',
        filePath: 'built-in:icm',
        content: `Run \`icm_validate(mode="quotes")\` on the target directory ($ARGUMENTS, or current workspace if blank) to verify every verbatim quote against \`sources/raw/\` and check \`_meta/keep-out.txt\` boundaries. Report any mismatches or violations.`,
      },
      {
        name: 'icm.run',
        description: 'Execute a single ICM stage with stage-scoped context (~8k budget), tool narrowing, and check.md Stop-and-Check gate',
        category: 'icm',
        source: 'builtin',
        filePath: 'built-in:icm',
        content: `Execute the ICM stage specified by \`$ARGUMENTS\` strictly following its L2 \`CONTEXT.md\` contract (Inputs, Process, Outputs, and Check). Stay within the stage's declared Inputs and Outputs, then stop at the \`## Check\` boundary.`,
      },
    ];

    for (const t of icmTemplates) {
      this.registerBuiltIn(t);
    }
    log.info('[PromptTemplateRegistry] Registered ' + icmTemplates.length + ' ICM Architect built-in templates');
  }

  loadWorkflowTemplates(): void {
    const workflowTemplates: PromptTemplate[] = [
      {
        name: 'plan',
        description: 'Read-only planning mode: inspect the codebase and produce a structured implementation plan before any edits',
        category: 'design',
        composerButton: true,
        source: 'builtin',
        filePath: 'built-in:workflows',
        content: `Create a concrete, structured implementation plan for this request: $ARGUMENTS

Read-only Plan Mode is enforced for this turn — do NOT attempt to edit files, write files, or run mutating commands.

1. **Explore first**: Inspect the relevant files, symbols, data flow, and existing tests so the plan is grounded in current code.
2. **Files & Changes**: List the exact files to add or modify and what each change does.
3. **Architecture & Trade-offs**: Explain key design decisions, constraints, and any non-obvious edge cases or alternatives.
4. **Risks & Compatibility**: Call out potential regressions, migration/config impacts, or security considerations.
5. **Verification Plan**: Specify exact positive and negative tests, typechecks, and build checks to validate the work.
6. **Wait for Approval**: End with any open questions or decisions needed, and wait for the user's approval before implementing.`,
      },
      {
        name: 'goal',
        description: 'Pin a compact Goal Contract across compactions with auto context enrichment & Geometric Reasoner gate',
        category: 'design',
        composerButton: true,
        source: 'builtin',
        filePath: 'built-in:workflows',
        content: `Goal Contract: $ARGUMENTS`,
      },
      {
        name: 'review',
        description: 'Get your changes reviewed by a fresh zero-history agent, then address findings commit-by-commit',
        category: 'review',
        composerButton: true,
        source: 'builtin',
        filePath: 'built-in:workflows',
        content: `Get the changes reviewed by a fresh, zero-history reviewer using Vibe's \`run_fresh_review\` tool, then address what it finds.

Changes to review: $ARGUMENTS
(If blank: commits not yet on upstream / \`origin/main\` plus uncommitted working-tree changes.)

1. First commit any relevant work-in-progress so commits are clean and trackable.
2. Call \`run_fresh_review\` (passing \`scope\` if specified). The reviewer has zero conversation history and returns structured JSON: \`blocker\`, \`major\`, \`minor\`, \`serializedState\`, \`upgradeRisk\`, and \`fixChecks\`.
3. Decide every finding — minors included — either fix it or push back with concrete evidence:
   - Attempt a minimal reproduction (unit test or concrete steps) for blockers and majors.
   - Make **one atomic commit per fix**, titled \`Review <severity>: <what was fixed>\` (where \`<severity>\` is \`blocker\`, \`major\`, or \`minor\`). Explain the bug and fix in the commit message. Keep useful regression tests; remove throwaway repro scaffolding in that same commit.
   - For each pushback, tell the user the finding in one line and why you are not fixing it.
   - Always pass along what the reviewer reported in \`serializedState\` and \`upgradeRisk\`.
4. If you applied fixes, run another round with \`run_fresh_review\` passing \`pushbacks\` and \`fixes_json\` (the fix commits + findings they address) to verify \`fixChecks\` come back \`resolved\`. Treat \`partial\` or \`unresolved\` checks as open findings. Pause and ask the user if a fix requires changing the plan or an architectural trade-off.`,
      },
      {
        name: 'simplify',
        description: 'Post-implementation cleanup: remove dead code, share helpers, undo shortcuts & leftovers',
        category: 'review',
        composerButton: true,
        hotkey: 'Alt+S',
        source: 'builtin',
        filePath: 'built-in:workflows',
        content: `Review your complete body of work ($ARGUMENTS).

1. Identify missed opportunities for simplicity and apply them carefully.
2. Code that made sense halfway through may no longer be needed — remove dead code and leftovers from earlier attempts.
3. Reuse existing helpers where appropriate instead of duplicating logic.
4. Find any shortcuts taken under time pressure and replace them with clean, idiomatic code.
5. Re-run relevant tests and typechecks after simplifying to verify zero regressions.`,
      },
      {
        name: 'land',
        description: 'Commit cleanly, verify tests, and optionally push & open a PR on a side branch (never main/master)',
        category: 'git',
        source: 'builtin',
        filePath: 'built-in:workflows',
        content: `Execute the **/land** workflow cleanly ($ARGUMENTS).

1. Inspect \`git status\`, \`git diff --stat\`, and the current branch name (\`git branch --show-current\`).
2. Run relevant build / typecheck / tests and confirm everything is green.
3. Stage and commit any uncommitted work with clear, atomic commit messages.
4. **Strict Vibe GitHub Containment & Side-Branch PR Policy**:
   - **NEVER** push directly to \`main\` or \`master\` (if currently on \`main\` or \`master\`, create and switch to a new feature side branch first, e.g. \`git checkout -b feat/<topic>\`).
   - Do NOT use raw \`bash\` \`git push\` (Vibe's GitHub containment blocks direct shell pushes). Instead, call Vibe's \`land_side_branch_pr\` tool (passing \`base_branch: "main"\`, \`pr_title\`, and \`pr_body\`), which is exclusively authorized for this user-invoked \`/land\` run and enforces side-branch-only PR creation with interactive approval. Never merge PRs without explicit user instruction.
5. Report the final branch name, commit SHA(s), verification summary, and PR URL (if opened).`,
      },
      {
        name: 'rebase',
        description: 'Cleanly rebase the current branch onto origin/main',
        category: 'git',
        source: 'builtin',
        filePath: 'built-in:workflows',
        content: `Rebase the current branch cleanly onto \`origin/main\` ($ARGUMENTS).

1. Check \`git status\` — refuse to start if there are uncommitted changes (ask user or stash cleanly first).
2. Run \`git fetch origin main\` and \`git rebase origin/main\`.
3. Resolve any conflicts carefully, preserving intent on both sides, and verify with build/typecheck/tests after the rebase completes.
4. Do NOT force-push automatically — summarize the rebased commits and ask before pushing.`,
      },
      {
        name: 'releasenotes',
        description: 'Draft user-facing Features and Bugfixes release notes from a git commit range',
        category: 'git',
        source: 'builtin',
        filePath: 'built-in:workflows',
        content: `Draft user-facing release notes for this requested range or set of changes: $ARGUMENTS
(If blank: determine the most recent release tag on \`main\` and analyze all commits since that tag.)

Structure the release notes in this exact order:
1. **Features**
2. **Improvements and Bug Fixes**

Guidelines:
- Write every note through the eyes of the user: explain what changed and how it helps them.
- Omit internal refactors, CI tweaks, or changes with no user-facing impact.
- Keep small fixes to one crisp bullet; give major capabilities a clear short paragraph.
- After writing the release notes, list any highlights that would benefit from a screenshot or short demo capture.`,
      },
    ];

    for (const t of workflowTemplates) {
      this.registerBuiltIn(t);
    }
    log.info('[PromptTemplateRegistry] Registered ' + workflowTemplates.length + ' engineering workflow built-in templates');
  }

  // ── Expansion ───────────────────────────────────────────────────────────

  /**
   * Expand a template by name: look up the template, substitute
   * argument placeholders, and return the expanded content.
   * Returns undefined if the template is not found.
   */
  expand(name: string, args: string[]): string | undefined {
    const template = this.getByNameOrAlias(name);
    if (!template) return undefined;

    return substituteArgs(template.content, args);
  }

  /**
   * Try to expand user input as a prompt template invocation.
   * Input format: /template-name arg1 arg2 "arg three"
   * Returns the expanded content, or the original text if not a template.
   */
  expandFromInput(text: string): string {
    if (!text.startsWith('/')) return text;

    const spaceIndex = text.indexOf(' ');
    const templateName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
    const argsString = spaceIndex === -1 ? '' : text.slice(spaceIndex + 1);

    const template = this.getByNameOrAlias(templateName);
    if (!template) return text;

    const args = parseCommandArgs(argsString);
    return substituteArgs(template.content, args);
  }

  // ── Private ─────────────────────────────────────────────────────────────

  private loadTemplateFromFile(filePath: string, source: 'user' | 'project'): PromptTemplate | null {
    let rawContent: string;
    try {
      rawContent = fs.readFileSync(filePath, 'utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[PromptTemplateRegistry] Failed to read ${filePath}: ${msg}`);
      return null;
    }

    const { frontmatter, body } = parseFrontmatter(rawContent);
    const name = path.basename(filePath, '.md');

    // Description: from frontmatter, or derive from first non-empty line
    let description = frontmatter.description ?? '';
    if (!description) {
      const firstLine = body.split('\n').find((line) => line.trim());
      if (firstLine) {
        description = firstLine.length > 60 ? firstLine.slice(0, 60) + '...' : firstLine;
      }
    }

    // Append source label
    const sourceLabel = `(${source})`;
    description = description ? `${description} ${sourceLabel}` : sourceLabel;

    const rawCat = (frontmatter.category ?? '').trim().toLowerCase();
    const category = VALID_CATEGORIES.has(rawCat as SkillCategory) ? (rawCat as SkillCategory) : 'custom';

    return {
      name,
      description,
      content: body,
      source,
      filePath,
      category,
      composerButton: frontmatter['composer-button'] === 'true' || undefined,
      hotkey: frontmatter.hotkey?.trim() || undefined,
      aliases: parseAliases(frontmatter.aliases),
    };
  }
}
