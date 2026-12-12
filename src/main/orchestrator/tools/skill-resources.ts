/**
 * read_skill_resource — Read-only tool for loading companion reference docs,
 * starter templates, and helper files bundled inside a registered skill's baseDir.
 *
 * Strictly jailed to the registered skill's canonical `baseDir` so it can never
 * traverse outside the skill directory or access arbitrary host files.
 */

import type { ToolDefinition, ToolResult } from '../types';
import type { SkillRegistry } from '../skills';

const MAX_RESOURCE_BYTES = 64 * 1024;

let registryProvider: (() => SkillRegistry | null) | null = null;

export function setSkillResourceRegistryProvider(provider: (() => SkillRegistry | null) | null): void {
  registryProvider = provider;
}

export const readSkillResourceTool: ToolDefinition = {
  id: 'read_skill_resource',
  description:
    'Read a companion reference document, template, or script bundled inside a registered Vibe skill (e.g. skill="icm-architect", path="references/core.md"). Pass path="" or omit path to list available resources for that skill.',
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
      description: 'Relative path inside the skill directory (e.g. "references/core.md" or "assets/templates/CONTEXT.md"). Omit or pass "" to list available resources.',
      required: false,
    },
  ],
  execute: async (args): Promise<ToolResult> => {
    const sr = registryProvider ? registryProvider() : null;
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
