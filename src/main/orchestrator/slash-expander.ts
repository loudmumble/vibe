/**
 * Unified Slash-Command & Skill Expander.
 *
 * Pure Node.js (zero Electron imports) so all orchestrator engines, IPC handlers,
 * CLI runners, and tests expand `/command` and `/skill` invocations identically.
 */

import { parseCommandArgs, PromptTemplateRegistry } from './prompt-templates';
import { SkillRegistry } from './skills';

export interface SlashExpansionResult {
  /** Expanded prompt text to pass to the orchestrator engine (equals original input when not matched). */
  expanded: string;
  /** True if a registered prompt template or skill matched. */
  matched: boolean;
  kind?: 'template' | 'skill';
  /** Canonical name of the matched template or skill. */
  name?: string;
  /** Raw argument string after the `/command` token. */
  rawArgs?: string;
  /** True when the matched slash command requires harness-enforced read-only Plan Mode for this turn. */
  enforcePlanMode?: boolean;
}

/**
 * Valid slash command names: letters, digits, dots, underscores, hyphens.
 * Crucially excludes `/` so Unix filesystem paths like `/etc/hosts` or `/home/user/foo`
 * never match as slash commands.
 */
const SLASH_COMMAND_RE = /^\/([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:[ \t]+([\s\S]*))?$/;
const MULTILINE_SLASH_RE = /^\/([a-zA-Z0-9][a-zA-Z0-9._-]*)\r?\n([\s\S]*)$/;

/**
 * Expand a leading `/command [args...]` invocation against `templateRegistry` first,
 * then `skillRegistry`. Unmatched inputs (including filesystem paths like `/etc/hosts`)
 * are returned untouched.
 */
export function expandSlashCommand(
  input: string,
  templateRegistry: PromptTemplateRegistry | null | undefined,
  skillRegistry: SkillRegistry | null | undefined,
): SlashExpansionResult {
  if (!input) {
    return { expanded: input, matched: false };
  }

  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) {
    return { expanded: input, matched: false };
  }
  let match = SLASH_COMMAND_RE.exec(trimmed);
  let matchedViaNewline = false;
  if (!match) {
    match = MULTILINE_SLASH_RE.exec(trimmed);
    matchedViaNewline = Boolean(match);
  }
  if (!match) {
    return { expanded: input, matched: false };
  }

  const token = match[1];
  const rawArgs = (match[2] ?? '').trim();

  // 1. Prompt templates (e.g. /plan, /speckit.specify, /icm.build, /simplify, /review, /land)
  if (templateRegistry) {
    const template = templateRegistry.getByNameOrAlias(token);
    if (template) {
      const isPlanTemplate = template.name.toLowerCase() === 'plan';
      // Only `/plan` accepts a newline immediately after the command token (e.g. `/plan\n...`
      // or bare `/plan` with appended active-file context); keep other commands like `/land`
      // on the stricter single-line token grammar so multiline prose never accidentally grants `/land`.
      if (matchedViaNewline && !isPlanTemplate) {
        return { expanded: input, matched: false };
      }
      const args = parseCommandArgs(rawArgs);
      const expanded = templateRegistry.expand(template.name, args);
      if (expanded !== undefined) {
        return {
          expanded,
          matched: true,
          kind: 'template',
          name: template.name,
          rawArgs,
          ...(isPlanTemplate ? { enforcePlanMode: true } : {}),
        };
      }
    }
  }

  if (matchedViaNewline) {
    return { expanded: input, matched: false };
  }

  // 2. Skills (e.g. /icm-architect, /grilling, /vplan, /domain-modeling, /wait-what, /handoff)
  if (skillRegistry) {
    const skill = skillRegistry.getByNameOrAlias(token);
    if (skill) {
      const body = skillRegistry.getContent(skill.name) ?? skill.content;
      const sections: string[] = [
        `[ACTIVE WORKFLOW SKILL: /${skill.name}]`,
        `Follow the skill instructions below carefully for this user request.`,
      ];

      if (skill.resources && skill.resources.length > 0) {
        const listed = skill.resources.slice(0, 40).join(', ');
        const extra = skill.resources.length > 40 ? ` (+${skill.resources.length - 40} more)` : '';
        sections.push(
          `Companion resources bundled with this skill (load on demand via \`read_skill_resource\` with \`skill: "${skill.name}"\`): ${listed}${extra}`,
        );
      }

      sections.push('---', body.trim(), '---');

      if (rawArgs) {
        sections.push(`User request / arguments:\n${rawArgs}`);
      } else {
        sections.push(
          `The user explicitly invoked /${skill.name} with no additional arguments. Begin the workflow immediately according to the instructions above.`,
        );
      }

      return {
        expanded: sections.join('\n\n'),
        matched: true,
        kind: 'skill',
        name: skill.name,
        rawArgs,
      };
    }
  }

  return { expanded: input, matched: false };
}
