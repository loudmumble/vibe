/**
 * Bundled multi-file skill directory resolver and safe companion resource enumerator.
 *
 * Strictly zero Electron imports so CLI, headless tests, and main process can
 * resolve `resources/skills/` reliably across both Vite dev and packaged builds.
 */

import * as fs from 'fs';
import * as path from 'path';

let bundledSkillsDirOverride: string | null = null;

/**
 * Override the bundled skills directory (used by tests or Electron main startup
 * when `app.isPackaged` points to `process.resourcesPath`).
 */
export function setBundledSkillsDir(dir: string | null): void {
  bundledSkillsDirOverride = dir;
}

/**
 * Resolve the path to Vibe's bundled `resources/skills` directory.
 * Checks (in order):
 *   1. Explicit override via `setBundledSkillsDir()`
 *   2. Packaged Electron `process.resourcesPath/resources/skills`
 *   3. Repo/dev paths relative to `__dirname` (`../../../resources/skills` and `../../../../resources/skills`)
 *   4. `process.cwd()/resources/skills`
 */
export function resolveBundledSkillsDir(): string | null {
  if (bundledSkillsDirOverride) {
    return fs.existsSync(bundledSkillsDirOverride) ? bundledSkillsDirOverride : null;
  }

  const candidates: string[] = [];

  const electronResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof electronResourcesPath === 'string' && electronResourcesPath.length > 0) {
    candidates.push(path.join(electronResourcesPath, 'resources', 'skills'));
    candidates.push(path.join(electronResourcesPath, 'skills'));
  }

  // From src/main/orchestrator -> ../../../resources/skills
  // From dist/main/orchestrator -> ../../../resources/skills
  candidates.push(path.resolve(__dirname, '..', '..', '..', 'resources', 'skills'));
  candidates.push(path.resolve(__dirname, '..', '..', '..', '..', 'resources', 'skills'));
  candidates.push(path.resolve(process.cwd(), 'resources', 'skills'));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible candidate
    }
  }

  return null;
}

/**
 * Returns true if `realTarget` is inside (or equal to) `realRoot`.
 */
export function isPathWithinRoot(realTarget: string, realRoot: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const MAX_ENUMERATED_RESOURCES = 120;
const MAX_RESOURCE_DEPTH = 4;

/**
 * Enumerate companion resource files inside a skill's `baseDir` (excluding SKILL.md
 * and dotfiles/node_modules). Rejects symlinks that escape `baseDir`.
 * Returned paths use POSIX forward slashes relative to `baseDir`.
 */
export function enumerateSkillResources(baseDir: string): string[] {
  if (!baseDir) return [];

  let realBase: string;
  try {
    realBase = fs.realpathSync(baseDir);
    if (!fs.statSync(realBase).isDirectory()) return [];
  } catch {
    return [];
  }

  const results: string[] = [];

  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_RESOURCE_DEPTH || results.length >= MAX_ENUMERATED_RESOURCES) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (results.length >= MAX_ENUMERATED_RESOURCES) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__pycache__') {
        continue;
      }

      const fullPath = path.join(dir, entry.name);
      let realPath: string;
      let stat: fs.Stats;
      try {
        realPath = fs.realpathSync(fullPath);
        if (!isPathWithinRoot(realPath, realBase)) continue;
        stat = fs.statSync(realPath);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (stat.isFile()) {
        const rel = path.relative(realBase, realPath).split(path.sep).join('/');
        if (rel === 'SKILL.md') continue;
        results.push(rel);
      }
    }
  };

  walk(realBase, 0);
  return results;
}
