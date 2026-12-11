import { describe, it, expect } from 'vitest';
import { VibeCLIAgent, parseCLIArgs } from './vibe-cli';

describe('vibe-cli arg parsing and provider propagation (D-36)', () => {
  it('handles invalid numeric flags without producing NaN', () => {
    const parsed = parseCLIArgs(['--context', 'not-a-number', '--temperature', 'invalid']);
    expect(parsed.contextBudget).toBe(32768);
    expect(parsed.temperature).toBe(0.7);
    expect(Number.isNaN(parsed.contextBudget)).toBe(false);
    expect(Number.isNaN(parsed.temperature)).toBe(false);
  });

  it('propagates CLI flags to ProviderRegistry and ModelManager', () => {
    const cli = new VibeCLIAgent({
      provider: 'llamacpp',
      model: 'my-gguf-model',
      baseUrl: 'http://127.0.0.1:19999',
      contextBudget: 65536,
      temperature: 0.2,
      enableThinking: false,
      autoApprove: false,
      agent: 'sisyphus',
    });

    const settings = cli.getProviderRegistry().getSettings();
    expect(settings.defaultProvider).toBe('llamacpp');
    expect(settings.defaultModel).toBe('my-gguf-model');
    expect(settings.providers.llamacpp.enabled).toBe(true);
    expect(settings.providers.llamacpp.baseUrl).toBe('http://127.0.0.1:19999');
    expect(settings.providers.llamacpp.llamacpp?.baseUrl).toBe('http://127.0.0.1:19999');
    expect(settings.maxContextBudget).toBe(65536);
    expect(settings.temperatureOverride).toBe(0.2);
    expect(settings.agentThinkingOverrides.sisyphus).toBe(0);
    expect(settings.approvalMode).toBe('destructiveReqConfirm');
    expect(settings.agentModelOverrides.sisyphus).toEqual({
      provider: 'llamacpp',
      model: 'my-gguf-model',
    });
  });

  it('propagates /model and /provider slash commands to ProviderRegistry', async () => {
    const cli = new VibeCLIAgent({
      provider: 'ollama',
      model: 'initial-model',
      agent: 'sisyphus',
    });

    await cli.handleCommand('/model updated-model:7b');
    expect(cli.getProviderRegistry().getSettings().defaultModel).toBe('updated-model:7b');
    expect(cli.getProviderRegistry().getSettings().agentModelOverrides.sisyphus?.model).toBe('updated-model:7b');

    await cli.handleCommand('/provider llamacpp http://127.0.0.1:18080');
    const settings = cli.getProviderRegistry().getSettings();
    expect(settings.defaultProvider).toBe('llamacpp');
    expect(settings.providers.llamacpp.enabled).toBe(true);
    expect(settings.providers.llamacpp.baseUrl).toBe('http://127.0.0.1:18080');
  });
});
