import React, { useEffect, useRef } from 'react';
import type { PromptTemplateInfo, SkillInfo, WorkflowCategory } from '../../stores/orchestratorStore';

export interface SlashCommandItem {
  name: string;
  description: string;
  kind: 'template' | 'skill';
  source: string;
  category: WorkflowCategory;
  composerButton?: boolean;
  hotkey?: string;
  aliases?: string[];
}

const CATEGORY_LABELS: Record<WorkflowCategory, { label: string; color: string }> = {
  speckit: { label: 'Spec-Kit', color: 'text-blue bg-blue/10 border-blue/30' },
  icm: { label: 'ICM', color: 'text-teal bg-teal/10 border-teal/30' },
  design: { label: 'Design', color: 'text-mauve bg-mauve/10 border-mauve/30' },
  review: { label: 'Review', color: 'text-yellow bg-yellow/10 border-yellow/30' },
  git: { label: 'Git', color: 'text-peach bg-peach/10 border-peach/30' },
  builtin: { label: 'Built-in', color: 'text-subtext0 bg-surface1 border-surface2' },
  custom: { label: 'Custom', color: 'text-green bg-green/10 border-green/30' },
};

/**
 * Merge prompt templates and skills into a unified deduplicated list of slash commands.
 * Templates take precedence when a name exists in both (matching slash-expander.ts).
 */
export function buildSlashCommandItems(
  templates: PromptTemplateInfo[],
  skills: SkillInfo[],
): SlashCommandItem[] {
  const map = new Map<string, SlashCommandItem>();

  for (const t of templates) {
    map.set(t.name.toLowerCase(), {
      name: t.name,
      description: t.description,
      kind: 'template',
      source: t.source,
      category: t.category ?? (t.name.startsWith('speckit.') ? 'speckit' : t.name.startsWith('icm.') ? 'icm' : 'custom'),
      composerButton: t.composerButton,
      hotkey: t.hotkey,
      aliases: t.aliases,
    });
  }

  for (const s of skills) {
    const key = s.name.toLowerCase();
    if (!map.has(key)) {
      map.set(key, {
        name: s.name,
        description: s.description,
        kind: 'skill',
        source: s.source,
        category: s.category ?? (s.source === 'builtin' ? 'builtin' : 'custom'),
        composerButton: s.composerButton,
        hotkey: s.hotkey,
        aliases: s.aliases,
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Parse the leading `/query` token when the user is actively typing a slash command
 * (no whitespace or second `/` yet). Returns `null` when the palette should stay closed.
 */
export function extractSlashQuery(input: string): string | null {
  if (!input.startsWith('/')) return null;
  // Close palette once user inserts whitespace or a path separator (e.g. /etc/hosts)
  if (/[\s/]/.test(input.slice(1))) return null;
  return input.slice(1).toLowerCase();
}

const LEADING_WORKFLOW_RE = /^\/([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:[ \t]+([\s\S]*)|(\r?\n[\s\S]*))?$/;
const MULTILINE_WORKFLOW_NAMES = new Set(['plan', 'goal']);

export type WorkflowCommandSpec =
  | string
  | { name: string; aliases?: readonly string[]; source?: string; kind?: 'template' | 'skill' };

function matchWorkflowCommand(
  tokenLower: string,
  knownCommands: readonly WorkflowCommandSpec[],
): { name: string; source?: string; kind?: 'template' | 'skill' } | null {
  for (const entry of knownCommands) {
    if (typeof entry === 'string') {
      if (entry.toLowerCase() === tokenLower) return { name: entry };
    } else {
      if (entry.name.toLowerCase() === tokenLower) return entry;
      if (entry.aliases?.some((a) => a.toLowerCase() === tokenLower)) return entry;
    }
  }
  return null;
}

function isCustomPlanOverride(entry: WorkflowCommandSpec | undefined): boolean {
  if (!entry || typeof entry === 'string') return false;
  return (entry.source !== undefined && entry.source !== 'builtin') || entry.kind === 'skill';
}

/**
 * Detect whether `input` starts with one of the `knownCommands` or any of their
 * aliases (case-insensitive) and return its canonical name, or `null` if not.
 * An immediate newline after the command token is only accepted for commands
 * whose main-process dispatcher supports newline-delimited bodies (built-in `/plan`, `/goal`).
 */
export function detectActiveWorkflowPrefix(
  input: string,
  knownCommands: readonly WorkflowCommandSpec[],
): string | null {
  if (!input) return null;
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) return null;
  const match = LEADING_WORKFLOW_RE.exec(trimmed);
  if (!match) return null;
  const matched = matchWorkflowCommand(match[1].toLowerCase(), knownCommands);
  if (!matched) return null;
  const lowerName = matched.name.toLowerCase();
  if (match[3] !== undefined) {
    if (!MULTILINE_WORKFLOW_NAMES.has(lowerName)) return null;
    if (lowerName === 'plan' && isCustomPlanOverride(matched)) return null;
  }
  return matched.name;
}

/**
 * Strip a leading known workflow prefix (or any of its aliases) while preserving
 * the rest of the user's text.
 */
export function stripWorkflowPrefix(
  input: string,
  knownCommands: readonly WorkflowCommandSpec[],
): string {
  if (!detectActiveWorkflowPrefix(input, knownCommands)) return input;
  const match = LEADING_WORKFLOW_RE.exec(input.trimStart());
  if (!match) return input;
  return (match[2] ?? match[3] ?? '').replace(/^[ \t]+/, '');
}

/**
 * Apply or swap a workflow slash prefix (`/${commandName} `) at the start of `input`
 * while preserving any existing user prompt text.
 */
export function applyWorkflowPrefix(
  input: string,
  commandName: string,
  knownCommands: readonly WorkflowCommandSpec[],
): string {
  const remainder = stripWorkflowPrefix(input, knownCommands).trimStart();
  return remainder ? `/${commandName} ${remainder}` : `/${commandName} `;
}

/**
 * Returns true when `input` invokes the built-in read-only `/plan` workflow (or an alias
 * resolving to it), which requires a fresh read-only turn rather than mid-run injection.
 * Custom user/project templates that override `plan` do not force Plan Mode.
 */
export function isProtectedPlanInput(
  input: string,
  knownCommands: readonly WorkflowCommandSpec[] = [],
): boolean {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) return false;
  const planTokenOwner = matchWorkflowCommand('plan', knownCommands);
  if (
    planTokenOwner &&
    (planTokenOwner.name.toLowerCase() !== 'plan' || isCustomPlanOverride(planTokenOwner))
  ) {
    return false;
  }
  if (/^\/plan(?:$|\s)/i.test(trimmed)) return true;
  return detectActiveWorkflowPrefix(trimmed, knownCommands)?.toLowerCase() === 'plan';
}

/**
 * Filter and rank slash commands by query against name, aliases, category, and description.
 */
export function filterSlashCommands(
  items: SlashCommandItem[],
  query: string,
  limit = 14,
): SlashCommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.slice(0, limit);

  const scored: Array<{ item: SlashCommandItem; score: number }> = [];
  for (const item of items) {
    const nameLower = item.name.toLowerCase();
    const aliasMatch = item.aliases?.find((a) => a.toLowerCase().startsWith(q));
    const aliasContains = item.aliases?.find((a) => a.toLowerCase().includes(q));
    const descLower = item.description.toLowerCase();

    let score = 0;
    if (nameLower === q || item.aliases?.some((a) => a.toLowerCase() === q)) {
      score = 100;
    } else if (nameLower.startsWith(q)) {
      score = 80;
    } else if (aliasMatch) {
      score = 75;
    } else if (nameLower.includes(q)) {
      score = 60;
    } else if (aliasContains) {
      score = 50;
    } else if (item.category.includes(q)) {
      score = 40;
    } else if (descLower.includes(q)) {
      score = 20;
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return scored.slice(0, limit).map((s) => s.item);
}

interface SlashCommandPaletteProps {
  items: SlashCommandItem[];
  selectedIndex: number;
  onSelect: (item: SlashCommandItem) => void;
  onHover: (index: number) => void;
}

const SlashCommandPalette: React.FC<SlashCommandPaletteProps> = ({
  items,
  selectedIndex,
  onSelect,
  onHover,
}) => {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector(`[data-slash-idx="${selectedIndex}"]`) as HTMLElement | null;
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  if (items.length === 0) return null;

  return (
    <div
      role="listbox"
      aria-label="Slash commands"
      className="absolute left-0 right-0 bottom-full mb-1.5 bg-surface0 border border-surface2 rounded-lg shadow-xl z-50 overflow-hidden"
    >
      <div className="flex items-center justify-between px-3 py-1.5 bg-mantle border-b border-surface1 text-[10px] text-subtext0">
        <span className="font-semibold text-mauve">Slash Commands &amp; Workflows</span>
        <span>↑↓ navigate · Tab/Enter select · Esc close</span>
      </div>
      <div ref={listRef} className="max-h-60 overflow-y-auto divide-y divide-surface1/40">
        {items.map((item, idx) => {
          const isSelected = idx === selectedIndex;
          const catMeta = CATEGORY_LABELS[item.category] ?? CATEGORY_LABELS.custom;
          return (
            <button
              key={`${item.kind}:${item.name}`}
              type="button"
              role="option"
              aria-selected={isSelected}
              data-slash-idx={idx}
              onMouseEnter={() => onHover(idx)}
              onMouseDown={(e) => {
                // Prevent textarea blur before selection
                e.preventDefault();
              }}
              onClick={() => onSelect(item)}
              className={`w-full text-left px-3 py-2 flex items-start gap-2 transition-colors ${
                isSelected ? 'bg-surface1 text-text' : 'text-text hover:bg-surface1/60'
              }`}
            >
              <span className="font-mono text-xs font-semibold text-mauve flex-shrink-0">
                /{item.name}
              </span>
              <span className="text-[11px] text-subtext0 truncate flex-1 mt-0.5">
                {item.description}
              </span>
              <div className="flex items-center gap-1 flex-shrink-0">
                {item.aliases && item.aliases.length > 0 && (
                  <span className="text-[9px] font-mono text-overlay1 hidden sm:inline">
                    /{item.aliases[0]}
                  </span>
                )}
                <span className={`px-1.5 py-0.5 rounded border text-[9px] font-medium ${catMeta.color}`}>
                  {catMeta.label}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
};

export default SlashCommandPalette;
