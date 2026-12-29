import { describe, it, expect } from 'vitest';
import {
  groupModelsForQuickPicker,
  getComposerRunOptionBadges,
} from './orchestratorComposerUtils';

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
