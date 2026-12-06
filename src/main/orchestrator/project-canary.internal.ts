/**
 * project-canary.internal — drift detection and enforcement for Vibe (INTERNAL).
 *
 * Replicates the Claude Code hook guardrail system natively in Vibe:
 * 1. On session start: reads seeds.json, injects directives + project map,
 *    runs drift detection across all projects.
 * 2. Before tool execution: verifies git remote matches seeds.json for any
 *    file operation in a project directory. Blocks on mismatch.
 * 3. On user message: detects renamed project names and injects corrections.
 *
 * This module is internal infrastructure (it references the local agent-hq /
 * command-center seeds.json layout) and is EXCLUDED from public builds. The
 * published `project-canary.ts` facade no-ops when this file is absent.
 */

import { existsSync, readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { resolve } from 'path';
import { homedir } from 'os';
import log from 'electron-log';
import type { SeedsData, DriftIssue, CanaryResult } from './project-canary.types';

// ─── Rename map for deprecated names ─────────────────────────────────────────

const RENAME_MAP: Record<string, string> = {
  proteus: 'pry',
  codegeniex: 'vibe',
};

// ─── Core ────────────────────────────────────────────────────────────────────

const HOME = homedir();
const SEEDS_PATH = resolve(HOME, 'agent-hq/projects/command-center/seeds.json');
const PROJECTS_ROOT = resolve(HOME, 'agent-hq/projects');

/**
 * Load and parse seeds.json. Returns null if unavailable.
 */
export function loadSeeds(): SeedsData | null {
  try {
    if (!existsSync(SEEDS_PATH)) {
      log.warn('[Canary] seeds.json not found at', SEEDS_PATH);
      return null;
    }
    return JSON.parse(readFileSync(SEEDS_PATH, 'utf8'));
  } catch (err) {
    log.error('[Canary] Failed to load seeds.json:', err);
    return null;
  }
}

/**
 * Run drift detection across all projects.
 * Returns a list of issues found.
 */
export function detectDrift(seeds: SeedsData): DriftIssue[] {
  const issues: DriftIssue[] = [];
  const normalize = (url: string) => url.replace(/\.git$/, '').replace(/\/$/, '');

  for (const p of seeds.projects) {
    if (!p.path || !p.repo || p.repo === 'n/a') continue;
    if (p.status === 'archived' || p.status === 'deprecated' || p.status === 'concept') continue;
    if (p.no_local_folder) continue;

    const localPath = p.path.replace(/^~/, HOME).replace(/\/$/, '');

    if (!existsSync(localPath)) {
      issues.push({
        projectId: p.id,
        type: 'missing',
        message: `seeds.json path=${p.path} but folder does not exist`,
      });
      continue;
    }

    const remoteName = p.git_remote_name || 'origin';
    try {
      const actual = execFileSync('git', ['-C', localPath, 'remote', 'get-url', remoteName], {
        encoding: 'utf8',
        timeout: 5000,
      }).trim();
      if (normalize(actual) !== normalize(p.repo)) {
        issues.push({
          projectId: p.id,
          type: 'mismatch',
          message: `seeds.json repo: ${p.repo} | actual remote (${remoteName}): ${actual}`,
        });
      }
    } catch (_e: unknown) {
      issues.push({
        projectId: p.id,
        type: 'no-git',
        message: `folder exists at ${localPath} but no git remote "${remoteName}" found`,
      });
    }
  }

  return issues;
}

/**
 * Generate the boot context string for system prompt injection.
 * Includes directives, project map, session protocol, and drift status.
 */
export function generateBootContext(seeds: SeedsData): string {
  const drift = detectDrift(seeds);

  let driftBlock: string;
  if (drift.length > 0) {
    driftBlock = `\n⛔ DRIFT DETECTED (${drift.length} issues):\n` +
      drift.map(d => `- [${d.type}] ${d.projectId}: ${d.message}`).join('\n') +
      '\nResolve before proceeding.\n';
  } else {
    driftBlock = '\n✓ DRIFT CHECK PASSED\n';
  }

  const directives = seeds.directives
    .map(d => `[${d.severity || 'normal'}] ${d.id}: ${d.text}`)
    .join('\n');

  const projects = seeds.projects
    .map(p => `${p.id} | ${p.name || p.id} | status=${p.status} | path=${p.path || 'n/a'}`)
    .join('\n');

  const proto = seeds.session_protocol || {};
  const formatSteps = (steps: string[] | undefined) =>
    (steps || []).map((s, i) => `  ${i + 1}. ${s}`).join('\n');

  return `# SEEDS.JSON BOOT CONTEXT (v${seeds.version || '?'})
${driftBlock}
## SESSION PROTOCOL
### Start:
${formatSteps(proto.start)}
### During:
${formatSteps(proto.during)}
### End:
${formatSteps(proto.end)}

## DIRECTIVES (${seeds.directives.length})
${directives}

## PROJECTS (${seeds.projects.length})
${projects}

seeds.json is the SINGLE SOURCE OF TRUTH. Do NOT create redundant state.
`;
}

/**
 * Pre-tool-use canary check. Call this before executing any file/bash tool.
 *
 * Returns { allowed: true } if the operation is safe, or
 * { allowed: false, reason: "..." } if there's a mismatch.
 */
export function checkToolUse(
  toolId: string,
  args: Record<string, unknown>,
  cwd: string,
): CanaryResult {
  const seeds = loadSeeds();
  if (!seeds) {
    return { allowed: true }; // Can't verify, allow but warn
  }

  // Extract target path from tool args
  let targetPath: string | null = null;

  if (toolId === 'write_file' || toolId === 'edit_file' || toolId === 'read_file') {
    targetPath = String(args.path ?? args.file_path ?? '');
  } else if (toolId === 'bash' || toolId === 'shell_execute') {
    const cmd = String(args.command ?? args.cmd ?? '');
    const projMatch = cmd.match(new RegExp(
      PROJECTS_ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/([^/\\s]+)'
    ));
    if (projMatch) targetPath = resolve(PROJECTS_ROOT, projMatch[1]);
  }

  if (!targetPath) return { allowed: true };

  // Resolve path
  targetPath = targetPath.replace(/^~/, HOME);
  if (!targetPath.startsWith('/')) targetPath = resolve(cwd, targetPath);

  // Only check paths inside projects root
  if (!targetPath.startsWith(PROJECTS_ROOT + '/')) return { allowed: true };

  // Extract project folder name
  const relative = targetPath.substring(PROJECTS_ROOT.length + 1);
  const projectFolder = relative.split('/')[0];

  // Exempt command-center
  if (projectFolder === 'command-center') return { allowed: true };

  // Find matching project in seeds.json
  const projectDir = resolve(PROJECTS_ROOT, projectFolder);
  const match = seeds.projects.find(p => {
    if (!p.path) return false;
    const seedPath = p.path.replace(/^~/, HOME).replace(/\/$/, '');
    return seedPath === projectDir;
  });

  if (!match) {
    log.warn(`[Canary] Folder "${projectFolder}" has no seeds.json entry`);
    return { allowed: true, reason: `Folder "${projectFolder}" not in seeds.json` };
  }

  // Verify git remote
  const expectedRepo = match.repo;
  if (!expectedRepo || expectedRepo === 'n/a') {
    return { allowed: true, projectId: match.id, projectName: match.name, projectStatus: match.status };
  }

  const remoteName = match.git_remote_name || 'origin';
  let actualRemote: string;
  try {
    actualRemote = execFileSync('git', ['-C', projectDir, 'remote', 'get-url', remoteName], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
  } catch (_e: unknown) {
    return { allowed: true, projectId: match.id, projectName: match.name, projectStatus: match.status };
  }

  const normalize = (url: string) => url.replace(/\.git$/, '').replace(/\/$/, '');
  if (normalize(actualRemote) !== normalize(expectedRepo)) {
    const reason = `CANARY BLOCK: "${projectFolder}" (${match.id}) git remote mismatch. ` +
      `Expected: ${expectedRepo} | Actual: ${actualRemote}. Resolve before proceeding.`;
    log.error('[Canary]', reason);
    return { allowed: false, reason, projectId: match.id };
  }

  return {
    allowed: true,
    projectId: match.id,
    projectName: match.name,
    projectStatus: match.status,
  };
}

/**
 * Scan user message for deprecated project names and return corrections.
 */
export function checkMessageForRenames(message: string): string[] {
  const lower = message.toLowerCase();
  const warnings: string[] = [];

  for (const [oldName, newName] of Object.entries(RENAME_MAP)) {
    if (lower.includes(oldName)) {
      warnings.push(`"${oldName}" was renamed to "${newName}"`);
    }
  }

  return warnings;
}
