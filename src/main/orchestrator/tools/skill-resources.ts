/**
 * read_skill_resource — Read-only tool for loading companion reference docs,
 * starter templates, and helper files bundled inside a registered skill's baseDir.
 *
 * Strictly jailed to the registered skill's canonical `baseDir` so it can never
 * traverse outside the skill directory or access arbitrary host files.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import { SkillRegistry } from '../skills';

const MAX_RESOURCE_BYTES = 64 * 1024;

let registryProvider: (() => SkillRegistry | null) | null = null;
const runBoundRegistries = new Map<string, { registry: SkillRegistry; realCwd: string | null }>();

function canonicalizeCwd(cwd: string | undefined): string | null {
  if (!cwd) return null;
  try {
    return fs.realpathSync(path.resolve(cwd));
  } catch {
    return path.resolve(cwd);
  }
}

export function setSkillResourceRegistryProvider(provider: (() => SkillRegistry | null) | null): void {
  registryProvider = provider;
}

/**
 * Pin the active `SkillRegistry` snapshot to a specific run (`requestId`) and
 * its workspace `cwd` so a mid-run workspace switch can never cause
 * `read_skill_resource` to resolve a same-named skill from a successor project.
 */
export function bindSkillRegistryForRun(requestId: string, registry: SkillRegistry, cwd?: string): void {
  if (!requestId) return;
  runBoundRegistries.set(requestId, {
    registry,
    realCwd: canonicalizeCwd(cwd ?? registry.getLoadedCwd() ?? undefined),
  });
}

export function unbindSkillRegistryForRun(requestId: string): void {
  if (!requestId) return;
  runBoundRegistries.delete(requestId);
}

function resolveRegistryForContext(ctx?: ToolContext): SkillRegistry | null {
  const ctxCwd = canonicalizeCwd(ctx?.cwd);

  if (ctx?.messageId) {
    const bound = runBoundRegistries.get(ctx.messageId);
    if (bound) {
      if (!ctxCwd || !bound.realCwd || bound.realCwd === ctxCwd) {
        return bound.registry;
      }
      // Run context cwd differs from bound snapshot: load an isolated registry for ctxCwd
      const isolated = new SkillRegistry();
      isolated.loadDefaults(ctxCwd);
      return isolated;
    }
  }

  const globalSr = registryProvider ? registryProvider() : null;
  if (globalSr) {
    const globalCwd = globalSr.getLoadedCwd();
    if (!ctxCwd || !globalCwd || globalCwd === ctxCwd) {
      return globalSr;
    }
    // Global registry was replaced by a workspace switch while this run kept its original ctx.cwd
    const isolated = new SkillRegistry();
    isolated.loadDefaults(ctxCwd);
    return isolated;
  }

  if (ctxCwd) {
    const isolated = new SkillRegistry();
    isolated.loadDefaults(ctxCwd);
    return isolated;
  }

  return null;
}

export const readSkillResourceTool: ToolDefinition = {
  id: 'read_skill_resource',
  description:
    'Read a skill\'s SKILL.md or a companion reference document, template, or script bundled inside a registered Vibe skill (e.g. skill="icm-architect", path="SKILL.md" or path="references/core.md"). Pass path="" or omit path to list available resources for that skill.',
  parameters: [
    {
      name: 'skill',
      type: 'string',
      description: 'Registered skill name (or alias), e.g. "icm-architect", "domain-modeling", "codebase-design".',
      required: true,
    },
    {
      name: 'path',
      type: 'string',
      description: 'Relative path inside the skill directory (e.g. "SKILL.md", "references/core.md", or "assets/templates/CONTEXT.md"). Omit or pass "" to list available resources.',
      required: false,
    },
  ],
  execute: async (args, ctx: ToolContext): Promise<ToolResult> => {
    const sr = resolveRegistryForContext(ctx);
    if (!sr) {
      return {
        success: false,
        output: 'Skill registry is not initialized.',
        error: 'Skill registry not initialized',
      };
    }

    const skillName = typeof args.skill === 'string' ? args.skill.trim() : '';
    if (!skillName) {
      return {
        success: false,
        output: 'Missing required parameter "skill".',
        error: 'Missing skill parameter',
      };
    }

    const skill = sr.getByNameOrAlias(skillName);
    if (!skill) {
      const available = sr.list().map((s) => s.name).sort().join(', ');
      return {
        success: false,
        output: `Unknown skill "${skillName}". Available skills: ${available || '(none)'}`,
        error: `Unknown skill: ${skillName}`,
      };
    }

    const relPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!relPath) {
      const resources = skill.resources ?? [];
      if (resources.length === 0) {
        return {
          success: true,
          output: `Skill "${skill.name}" has no companion resource files.`,
        };
      }
      return {
        success: true,
        output: `Companion resources for skill "${skill.name}":\n${resources.map((r) => `- ${r}`).join('\n')}`,
      };
    }

    const res = sr.readResource(skill.name, relPath, MAX_RESOURCE_BYTES);
    if (!res.ok) {
      return {
        success: false,
        output: res.error,
        error: res.error,
      };
    }

    return {
      success: true,
      output: res.content,
      truncated: res.truncated,
    };
  },
};
