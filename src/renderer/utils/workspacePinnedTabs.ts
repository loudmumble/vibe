export const PINNED_RIGHT_TABS_STORAGE_KEY = 'vibe_pinned_right_tabs_v1';
export const MAX_PINNED_RIGHT_TABS = 6;
export const DEFAULT_PINNED_RIGHT_TABS: readonly string[] = ['agent', 'media', 'git', 'settings'];

export interface QuickPickerModelInput {
  id: string;
  name?: string;
  displayName?: string;
  provider: string;
  metadata?: Record<string, string>;
}

export interface QuickPickerProviderInput {
  id: string;
  displayName: string;
}

export interface QuickPickerModelGroup<T extends QuickPickerModelInput = QuickPickerModelInput> {
  groupKey: string;
  groupLabel: string;
  providerId: string;
  models: T[];
}

export interface ComposerRunOptionInput {
  pathJailOverride: boolean;
  secretRedactionEnabled: boolean;
  autoApprove: boolean;
  autoGitCommit: boolean;
  browserVerify: boolean;
  maxIterOverride: number | null;
  defaultMaxIter: number;
}

export interface ComposerRunOptionBadge {
  id: 'path-jail' | 'redaction-off' | 'auto-approve' | 'auto-git' | 'browser-verify' | 'max-iter';
  label: string;
  tone: 'danger' | 'warn' | 'info';
  title: string;
}

/**
 * Filter, deduplicate, and cap a raw list of pinned right-panel tab IDs.
 */
export function sanitizePinnedTabs(
  raw: unknown,
  validIds: ReadonlySet<string>,
  max: number = MAX_PINNED_RIGHT_TABS,
): string[] {
  if (!Array.isArray(raw) || max <= 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    if (!validIds.has(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Load persisted pinned right-panel tab IDs from storage.
 * - Missing key -> returns sanitized defaults.
 * - Explicit empty array ("[]") -> respects the user's choice and returns [].
 * - Corrupt JSON or storage error -> safely falls back to sanitized defaults.
 */
export function loadPinnedRightTabs(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  validIds: ReadonlySet<string>,
  defaults: readonly string[] = DEFAULT_PINNED_RIGHT_TABS,
  max: number = MAX_PINNED_RIGHT_TABS,
): string[] {
  const fallback = sanitizePinnedTabs([...defaults], validIds, max);
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(PINNED_RIGHT_TABS_STORAGE_KEY);
    if (raw === null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return fallback;
    return sanitizePinnedTabs(parsed, validIds, max);
  } catch {
    return fallback;
  }
}

export function savePinnedRightTabs(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  tabs: readonly string[],
): void {
  if (!storage) return;
  try {
    storage.setItem(PINNED_RIGHT_TABS_STORAGE_KEY, JSON.stringify(tabs));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/**
 * Toggle a right-panel tab in the pinned list while enforcing validity and cap.
 */
export function togglePinnedRightTab(
  current: readonly string[],
  tabId: string,
  validIds: ReadonlySet<string>,
  max: number = MAX_PINNED_RIGHT_TABS,
): { next: string[]; action: 'pinned' | 'unpinned' | 'ignored' } {
  const sanitized = sanitizePinnedTabs([...current], validIds, max);
  if (!validIds.has(tabId)) {
    return { next: sanitized, action: 'ignored' };
  }
  if (sanitized.includes(tabId)) {
    return {
      next: sanitized.filter((id) => id !== tabId),
      action: 'unpinned',
    };
  }
  if (sanitized.length >= max) {
    return { next: sanitized, action: 'ignored' };
  }
  return {
    next: [...sanitized, tabId],
    action: 'pinned',
  };
}

/**
 * Group available provider models for the 1-click Orchestrator header model picker.
 * Supports optional multi-token search filtering and endpoint sub-grouping when
 * `metadata.endpointName` is present (e.g. named local endpoints).
 */
export function groupModelsForQuickPicker<T extends QuickPickerModelInput>(
  models: readonly T[],
  providers: readonly QuickPickerProviderInput[],
  query: string = '',
): QuickPickerModelGroup<T>[] {
  const providerNameById = new Map<string, string>();
  for (const p of providers) {
    providerNameById.set(p.id, p.displayName || p.id);
  }

  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const groups = new Map<string, QuickPickerModelGroup<T>>();

  for (const model of models) {
    const providerLabel = providerNameById.get(model.provider) ?? model.provider;
    const endpointName = model.metadata?.endpointName?.trim();
    const groupKey = endpointName ? `${model.provider}::${endpointName}` : model.provider;
    const groupLabel = endpointName ? `${providerLabel} · ${endpointName}` : providerLabel;

    if (tokens.length > 0) {
      const haystack = `${model.id} ${model.name ?? ''} ${model.displayName ?? ''} ${providerLabel} ${endpointName ?? ''}`.toLowerCase();
      if (!tokens.every((t) => haystack.includes(t))) continue;
    }

    let group = groups.get(groupKey);
    if (!group) {
      group = {
        groupKey,
        groupLabel,
        providerId: model.provider,
        models: [],
      };
      groups.set(groupKey, group);
    }
    group.models.push(model);
  }

  return Array.from(groups.values());
}

/**
 * Derive always-visible footer badges for the compacted Composer Run Options control.
 * Security-critical overrides (Path Jail Override ON, Secret Redaction OFF) are ALWAYS
 * surfaced as prominent danger badges so unsafe states are never hidden inside a popover.
 */
export function getComposerRunOptionBadges(opts: ComposerRunOptionInput): ComposerRunOptionBadge[] {
  const badges: ComposerRunOptionBadge[] = [];
  if (opts.pathJailOverride) {
    badges.push({
      id: 'path-jail',
      label: '⚠️ Path Jail OFF',
      tone: 'danger',
      title: 'SECURITY RISK: Path Jail Override is enabled — file tools can access paths outside the working directory',
    });
  }
  if (!opts.secretRedactionEnabled) {
    badges.push({
      id: 'redaction-off',
      label: '⚠️ Redaction OFF',
      tone: 'danger',
      title: 'Secret redaction is disabled for this session (exports remain redacted)',
    });
  }
  if (opts.autoApprove) {
    badges.push({
      id: 'auto-approve',
      label: 'Auto-approve',
      tone: 'warn',
      title: 'Tool approval gates are bypassed',
    });
  }
  if (opts.autoGitCommit) {
    badges.push({
      id: 'auto-git',
      label: 'Auto-git',
      tone: 'info',
      title: 'Auto git commit & push enabled',
    });
  }
  if (opts.browserVerify) {
    badges.push({
      id: 'browser-verify',
      label: 'Browser verify',
      tone: 'info',
      title: 'Browser verification enabled',
    });
  }
  if (opts.maxIterOverride !== null && opts.maxIterOverride !== opts.defaultMaxIter) {
    badges.push({
      id: 'max-iter',
      label: opts.maxIterOverride === 0 ? 'Max iter: ∞' : `Max iter: ${opts.maxIterOverride}`,
      tone: 'info',
      title: opts.maxIterOverride === 0 ? 'Unlimited agent iterations' : `Custom max iterations: ${opts.maxIterOverride}`,
    });
  }
  return badges;
}
