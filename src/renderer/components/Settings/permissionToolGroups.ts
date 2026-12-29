export type ToolPermissionGroupId =
  | 'shell'
  | 'files'
  | 'git'
  | 'browser'
  | 'security'
  | 'integrations'
  | 'other';

export interface ToolPermissionGroup {
  id: ToolPermissionGroupId;
  label: string;
  description: string;
  tools: string[];
  gatedCount: number;
  hiddenReadOnlyCount: number;
}

const GROUP_META: ReadonlyArray<{
  id: ToolPermissionGroupId;
  label: string;
  description: string;
}> = [
  {
    id: 'shell',
    label: 'Shell & Background Processes',
    description: 'Unified bash execution and background process control',
  },
  {
    id: 'files',
    label: 'Files & Code Intelligence',
    description: 'Workspace file edits, reads, search, and TypeScript diagnostics',
  },
  {
    id: 'git',
    label: 'Git & Branch Workflows',
    description: 'Commits, staging, PR landing, and handoff docs',
  },
  {
    id: 'browser',
    label: 'Browser & Computer-Use',
    description: 'Sandboxed headless browser automation and visual inspection',
  },
  {
    id: 'security',
    label: 'Reverse Engineering & Security',
    description: 'GDB, heap/hex inspection, ROP, decompiler, and security scanners',
  },
  {
    id: 'integrations',
    label: 'Integrations, Media & Research',
    description: 'Email, calendar, ComfyUI media, benchmarks, library, and ICM tools',
  },
  {
    id: 'other',
    label: 'Agents, MCP & Other Tools',
    description: 'Sub-agent delegation, MCP servers, and miscellaneous tools',
  },
];

export function classifyToolGroup(toolId: string): ToolPermissionGroupId {
  const id = toolId.trim().toLowerCase();
  if (id === 'bash' || id.startsWith('process_')) return 'shell';
  if (
    id === 'write_file' ||
    id === 'edit_file' ||
    id === 'read_file' ||
    id === 'list_dir' ||
    id === 'glob' ||
    id === 'search_code' ||
    id === 'semantic_search' ||
    id === 'get_diagnostics' ||
    id === 'find_references' ||
    id === 'go_to_definition'
  ) {
    return 'files';
  }
  if (
    id.startsWith('git_') ||
    id === 'land_side_branch_pr' ||
    id === 'write_handoff_doc' ||
    id === 'run_fresh_review'
  ) {
    return 'git';
  }
  if (id.startsWith('browser_') || id === 'computer_use' || id.startsWith('youtube_')) {
    return 'browser';
  }
  if (
    id === 'gdb_run' ||
    id === 'heap_analyze' ||
    id === 'hex_inspect' ||
    id === 'callgraph_analyze' ||
    id === 'rop_gadgets' ||
    id === 'decompile' ||
    id === 'binary_analyze' ||
    id.startsWith('mona_') ||
    id.startsWith('sec_') ||
    id.startsWith('hog_')
  ) {
    return 'security';
  }
  if (
    id.startsWith('email_') ||
    id.startsWith('calendar_') ||
    id.startsWith('comfyui_') ||
    id.startsWith('media_') ||
    id.startsWith('autoresearch_') ||
    id.startsWith('benchmark_') ||
    id.startsWith('library_') ||
    id.startsWith('mojodojo_') ||
    id.startsWith('icm_') ||
    id.startsWith('graphify_') ||
    id.startsWith('wiki_')
  ) {
    return 'integrations';
  }
  return 'other';
}

/**
 * Group registered tools logically for the Permissions panel.
 *
 * When `showReadOnly` is false (default), only tools that are either default-gated
 * (`defaultRiskyTools`) or currently gated (`riskyTools`) are displayed, eliminating
 * visual clutter from dozens of unchecked read-only tools while keeping full granular
 * control whenever `showReadOnly` is toggled on or a search query is typed.
 */
export function buildGroupedPermissionTools(params: {
  allTools: readonly string[];
  riskyTools: ReadonlySet<string>;
  defaultRiskyTools: ReadonlySet<string>;
  showReadOnly: boolean;
  query?: string;
}): ToolPermissionGroup[] {
  const q = (params.query ?? '').trim().toLowerCase();
  const buckets = new Map<
    ToolPermissionGroupId,
    { visible: string[]; hiddenReadOnly: number; gated: number }
  >();

  for (const meta of GROUP_META) {
    buckets.set(meta.id, { visible: [], hiddenReadOnly: 0, gated: 0 });
  }

  for (const rawId of params.allTools) {
    const id = rawId.trim();
    if (!id) continue;
    const groupId = classifyToolGroup(id);
    const bucket = buckets.get(groupId)!;

    const isGated = params.riskyTools.has(id);
    const isDefaultGated = params.defaultRiskyTools.has(id);
    if (isGated) bucket.gated++;

    const matchesQuery = !q || id.toLowerCase().includes(q);
    if (!matchesQuery) continue;

    if (params.showReadOnly || q.length > 0 || isGated || isDefaultGated) {
      bucket.visible.push(id);
    } else {
      bucket.hiddenReadOnly++;
    }
  }

  const groups: ToolPermissionGroup[] = [];
  for (const meta of GROUP_META) {
    const bucket = buckets.get(meta.id)!;
    if (bucket.visible.length === 0 && (!params.showReadOnly || bucket.hiddenReadOnly === 0)) {
      continue;
    }
    // Order gated/default-gated tools first, then alphabetically
    bucket.visible.sort((a, b) => {
      const aPri = params.defaultRiskyTools.has(a) || params.riskyTools.has(a) ? 0 : 1;
      const bPri = params.defaultRiskyTools.has(b) || params.riskyTools.has(b) ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return a.localeCompare(b);
    });
    groups.push({
      id: meta.id,
      label: meta.label,
      description: meta.description,
      tools: bucket.visible,
      gatedCount: bucket.gated,
      hiddenReadOnlyCount: bucket.hiddenReadOnly,
    });
  }

  return groups;
}

/** Apply a group-level check/uncheck to the current risky-tools set cleanly. */
export function setToolsInRiskySet(
  currentRisky: ReadonlySet<string>,
  targetTools: readonly string[],
  gated: boolean,
): string[] {
  const next = new Set(currentRisky);
  for (const tool of targetTools) {
    if (gated) next.add(tool);
    else next.delete(tool);
  }
  return [...next].sort();
}
