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
 * Group available provider models for the 1-click Orchestrator header model picker.
 * Supports multi-token search filtering and endpoint sub-grouping when
 * `metadata.endpointName` is present (named local endpoints).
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
 * Derive always-visible inline badges for active non-default Composer Run Options.
 * Security-critical overrides (Path Jail Override ON, Secret Redaction OFF) are always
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
