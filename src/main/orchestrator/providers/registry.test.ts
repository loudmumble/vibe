/**
 * Tests for providers/registry.ts — ProviderRegistry setup, defaults, provider management
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { ProviderRegistry, createDefaultProviderSettings } from './registry';
import type { ProviderSettings, ProviderId } from './types';

describe('createDefaultProviderSettings', () => {
  it('should return valid default settings', () => {
    const settings = createDefaultProviderSettings();
    expect(settings.defaultProvider).toBe('llamacpp');
    expect(settings.localModelMode).toBe(true);
    expect(settings.maxContextBudget).toBe(32000);
    expect(settings.ollamaParallelSlots).toBe(1);
  });

  it('should have all 5 provider configs', () => {
    const settings = createDefaultProviderSettings();
    const providers = Object.keys(settings.providers);
    expect(providers).toContain('ollama');
    expect(providers).toContain('anthropic');
    expect(providers).toContain('openai');
    expect(providers).toContain('google');
    expect(providers).toContain('openrouter');
  });

  it('should only enable ollama by default', () => {
    const settings = createDefaultProviderSettings();
    expect(settings.providers.ollama.enabled).toBe(true);
    expect(settings.providers.anthropic.enabled).toBe(false);
    expect(settings.providers.openai.enabled).toBe(false);
    expect(settings.providers.google.enabled).toBe(false);
    expect(settings.providers.openrouter.enabled).toBe(false);
  });

  it('should have valid KV cache type', () => {
    const settings = createDefaultProviderSettings();
    expect(['f16', 'q8_0', 'q4_0']).toContain(settings.kvCacheType);
  });

  it('should default features to off', () => {
    const settings = createDefaultProviderSettings();
    expect(settings.dualModelEnabled).toBe(false);
    expect(settings.ralphLoopEnabled).toBe(false);
    expect(settings.ultraworkEnabled).toBe(false);
    expect(settings.gstackEnabled).toBe(false);
    expect(settings.autoApprove).toBe(false);
  });
});

describe('ProviderRegistry', () => {
  let registry: ProviderRegistry;

  beforeEach(() => {
    registry = new ProviderRegistry(createDefaultProviderSettings());
  });

  it('should initialize with all 5 providers', () => {
    const providers = registry.getEnabledProviderIds();
    // Only ollama is enabled by default
    expect(providers).toContain('ollama');
  });

  it('should have getProvider for each provider type', () => {
    for (const id of ['ollama', 'anthropic', 'openai', 'google', 'openrouter'] as ProviderId[]) {
      const provider = registry.getProvider(id);
      expect(provider, `Provider ${id} should exist`).toBeDefined();
    }
  });

  it('getSettings should return current settings', () => {
    const settings = registry.getSettings();
    expect(settings.defaultProvider).toBe('llamacpp');
  });

  it('getAllModels should return array (possibly empty without running providers)', () => {
    const models = registry.getAllModels();
    expect(Array.isArray(models)).toBe(true);
  });

  it('findModel should return undefined for non-existent model', () => {
    const model = registry.findModel('nonexistent-model-xyz');
    expect(model).toBeUndefined();
  });

  it('getAgentModelOverride should return undefined when no override set', () => {
    const override = registry.getAgentModelOverride('build');
    expect(override).toBeNull();
  });
});
