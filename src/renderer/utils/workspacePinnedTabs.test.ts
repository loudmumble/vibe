import { describe, it, expect } from 'vitest';
import {
  PINNED_RIGHT_TABS_STORAGE_KEY,
  MAX_PINNED_RIGHT_TABS,
  DEFAULT_PINNED_RIGHT_TABS,
  sanitizePinnedTabs,
  loadPinnedRightTabs,
  savePinnedRightTabs,
  togglePinnedRightTab,
  groupModelsForQuickPicker,
  getComposerRunOptionBadges,
} from './workspacePinnedTabs';

const VALID_TABS = new Set([
  'agent',
  'media',
  'git',
  'settings',
  'tickets',
  'search',
  'benchmark',
  'ai',
  'network',
]);

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe('workspacePinnedTabs', () => {
  it('sanitizes invalid IDs, non-strings, duplicates, and enforces max cap', () => {
    const result = sanitizePinnedTabs(
      ['agent', 'unknown-tab', 42, 'git', 'agent', 'media', 'settings', 'tickets', 'search', 'benchmark'],
      VALID_TABS,
      4,
    );
    expect(result).toEqual(['agent', 'git', 'media', 'settings']);
  });

  it('returns sanitized defaults when storage key is missing or corrupt', () => {
    const empty = makeMemoryStorage();
    expect(loadPinnedRightTabs(empty, VALID_TABS)).toEqual([...DEFAULT_PINNED_RIGHT_TABS]);

    const corrupt = makeMemoryStorage({ [PINNED_RIGHT_TABS_STORAGE_KEY]: '{not-valid-json' });
    expect(loadPinnedRightTabs(corrupt, VALID_TABS)).toEqual([...DEFAULT_PINNED_RIGHT_TABS]);

    const nonArray = makeMemoryStorage({ [PINNED_RIGHT_TABS_STORAGE_KEY]: '{"a":1}' });
    expect(loadPinnedRightTabs(nonArray, VALID_TABS)).toEqual([...DEFAULT_PINNED_RIGHT_TABS]);
  });

  it('preserves explicit empty array when user unpins all tabs', () => {
    const storage = makeMemoryStorage({ [PINNED_RIGHT_TABS_STORAGE_KEY]: '[]' });
    expect(loadPinnedRightTabs(storage, VALID_TABS)).toEqual([]);
  });

  it('persists and reloads pinned tabs cleanly, and ignores storage errors', () => {
    const storage = makeMemoryStorage();
    savePinnedRightTabs(storage, ['git', 'media']);
    expect(loadPinnedRightTabs(storage, VALID_TABS)).toEqual(['git', 'media']);

    const throwingStorage = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
    };
    expect(() => savePinnedRightTabs(throwingStorage, ['git'])).not.toThrow();
    expect(loadPinnedRightTabs(throwingStorage, VALID_TABS)).toEqual([...DEFAULT_PINNED_RIGHT_TABS]);
  });

  it('toggles pins, rejects unknown tab IDs, and enforces MAX_PINNED_RIGHT_TABS without evicting existing pins', () => {
    const pinned = togglePinnedRightTab(['agent', 'git'], 'media', VALID_TABS);
    expect(pinned).toEqual({ next: ['agent', 'git', 'media'], action: 'pinned' });

    const unpinned = togglePinnedRightTab(pinned.next, 'git', VALID_TABS);
    expect(unpinned).toEqual({ next: ['agent', 'media'], action: 'unpinned' });

    const unknown = togglePinnedRightTab(unpinned.next, 'nonexistent', VALID_TABS);
    expect(unknown).toEqual({ next: ['agent', 'media'], action: 'ignored' });

    const full = ['agent', 'media', 'git', 'settings', 'tickets', 'search'];
    expect(full.length).toBe(MAX_PINNED_RIGHT_TABS);
    const overCap = togglePinnedRightTab(full, 'benchmark', VALID_TABS);
    expect(overCap).toEqual({ next: full, action: 'ignored' });
  });
});

describe('groupModelsForQuickPicker', () => {
  const providers = [
    { id: 'ollama', displayName: 'Ollama' },
    { id: 'local_endpoint', displayName: 'Local Endpoints' },
    { id: 'anthropic', displayName: 'Anthropic' },
  ];

  const models = [
    { id: 'qwen3:32b', displayName: 'Qwen 3 32B', provider: 'ollama' },
    {
      id: 'ep:rig-b::qwen3-coder',
      displayName: 'qwen3-coder',
      provider: 'local_endpoint',
      metadata: { endpointName: 'Rig B (RTX 4090)' },
    },
    {
      id: 'ep:mac-studio::deepseek-r1',
      displayName: 'deepseek-r1',
      provider: 'local_endpoint',
      metadata: { endpointName: 'Mac Studio' },
    },
    { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', provider: 'anthropic' },
  ];

  it('groups models by provider and splits named local endpoints into distinct groups', () => {
    const groups = groupModelsForQuickPicker(models, providers);
    expect(groups.map((g) => g.groupLabel)).toEqual([
      'Ollama',
      'Local Endpoints · Rig B (RTX 4090)',
      'Local Endpoints · Mac Studio',
      'Anthropic',
    ]);
    expect(groups[1].models[0].id).toBe('ep:rig-b::qwen3-coder');
  });

  it('supports multi-token search across model ID, displayName, provider, and endpoint name', () => {
    const byEndpoint = groupModelsForQuickPicker(models, providers, 'rig 4090 coder');
    expect(byEndpoint).toHaveLength(1);
    expect(byEndpoint[0].models.map((m) => m.id)).toEqual(['ep:rig-b::qwen3-coder']);

    const noMatch = groupModelsForQuickPicker(models, providers, 'nonexistent-model-xyz');
    expect(noMatch).toEqual([]);
  });
});

describe('getComposerRunOptionBadges', () => {
  it('returns empty badges when all options are at safe defaults', () => {
    const badges = getComposerRunOptionBadges({
      pathJailOverride: false,
      secretRedactionEnabled: true,
      autoApprove: false,
      autoGitCommit: false,
      browserVerify: false,
      maxIterOverride: null,
      defaultMaxIter: 500,
    });
    expect(badges).toEqual([]);
  });

  it('always surfaces danger badges when Path Jail Override is ON or Secret Redaction is OFF', () => {
    const badges = getComposerRunOptionBadges({
      pathJailOverride: true,
      secretRedactionEnabled: false,
      autoApprove: true,
      autoGitCommit: true,
      browserVerify: true,
      maxIterOverride: 0,
      defaultMaxIter: 500,
    });
    expect(badges.map((b) => ({ id: b.id, tone: b.tone, label: b.label }))).toEqual([
      { id: 'path-jail', tone: 'danger', label: '⚠️ Path Jail OFF' },
      { id: 'redaction-off', tone: 'danger', label: '⚠️ Redaction OFF' },
      { id: 'auto-approve', tone: 'warn', label: 'Auto-approve' },
      { id: 'auto-git', tone: 'info', label: 'Auto-git' },
      { id: 'browser-verify', tone: 'info', label: 'Browser verify' },
      { id: 'max-iter', tone: 'info', label: 'Max iter: ∞' },
    ]);
  });

  it('does not show a max-iter badge when maxIterOverride equals defaultMaxIter', () => {
    const badges = getComposerRunOptionBadges({
      pathJailOverride: false,
      secretRedactionEnabled: true,
      autoApprove: false,
      autoGitCommit: false,
      browserVerify: false,
      maxIterOverride: 500,
      defaultMaxIter: 500,
    });
    expect(badges).toEqual([]);
  });
});
