/**
 * Tests for model-manager.ts — model role mapping, assignment logic, GPU detection
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { ModelRole } from './model-manager';
import { ModelManager } from './model-manager';
import { ProviderRegistry, createDefaultProviderSettings } from './providers/registry';
import type { ProviderId, ProviderModelInfo } from './providers/types';

// ─── ROLE_PREFERENCES and AGENT_ROLE_MAP validation ─────────────────────────
// These are private constants but their correctness is critical to assignment.
// We validate through the public interface.

describe('ModelManager', () => {
  let registry: ProviderRegistry;
  let manager: ModelManager;

  beforeEach(() => {
    registry = new ProviderRegistry(createDefaultProviderSettings());
    manager = new ModelManager(registry);
  });

  it('should instantiate without errors', () => {
    expect(manager).toBeDefined();
  });

  it('getGpuCount should default to 0', () => {
    expect(manager.getGpuCount()).toBe(0);
  });

  it('isMultiGpu should be false by default', () => {
    expect(manager.isMultiGpu()).toBe(false);
  });

  it('getCalibrationStatus should be "none" initially', () => {
    expect(manager.getCalibrationStatus()).toBe('none');
  });

  it('getCalibrationData should be null initially', () => {
    expect(manager.getCalibrationData()).toBeNull();
  });

  it('isCalibrationStale should be false when no data', () => {
    expect(manager.isCalibrationStale()).toBe(false);
  });

  it('getTierModelOverrides should return empty strings initially', () => {
    const overrides = manager.getTierModelOverrides();
    expect(overrides.tier1Model).toBe('');
    expect(overrides.tier2Model).toBe('');
  });

  it('getCustomModels should return empty array initially', () => {
    expect(manager.getCustomModels()).toEqual([]);
  });

  it('addCustomModel should reject duplicates', async () => {
    // First add should succeed
    const result1 = await manager.addCustomModel({ name: 'test-model' });
    expect(result1.success).toBe(true);

    // Second add should fail
    const result2 = await manager.addCustomModel({ name: 'test-model' });
    expect(result2.success).toBe(false);
    expect(result2.error).toContain('already exists');
  });

  it('removeCustomModel should remove the model', async () => {
    await manager.addCustomModel({ name: 'test-model' });
    manager.removeCustomModel('test-model');
    expect(manager.getCustomModels()).toEqual([]);
  });

  it('assignModelsToAgents should return assignments', () => {
    const assignments = manager.assignModelsToAgents();
    // Even with no models, assignments are attempted
    expect(Array.isArray(assignments)).toBe(true);
  });
});

// ─── DEFAULT_PHASE_MAP ──────────────────────────────────────────────────────

describe('ModelManager.DEFAULT_PHASE_MAP', () => {
  it('should have all 4 phases mapped', () => {
    const map = ModelManager.DEFAULT_PHASE_MAP;
    expect(map).toHaveProperty('plan');
    expect(map).toHaveProperty('build');
    expect(map).toHaveProperty('review');
    expect(map).toHaveProperty('revise');
  });

  it('plan and revise should use tier 1 (heavy model)', () => {
    const map = ModelManager.DEFAULT_PHASE_MAP;
    expect(map.plan).toBe(1);
    expect(map.revise).toBe(1);
  });

  it('build and review should use tier 2 (fast model)', () => {
    const map = ModelManager.DEFAULT_PHASE_MAP;
    expect(map.build).toBe(2);
    expect(map.review).toBe(2);
  });
});

// ─── Agent-Cloud Defaults Pattern Validation ────────────────────────────────
// These tests verify the AGENT_CLOUD_DEFAULTS mapping is consistent with
// agent definitions. Since the map is private, we test through assignment behavior.

describe('Assignment priority chain', () => {
  it('with no providers configured, should still not throw', () => {
    const settings = createDefaultProviderSettings();
    // Disable all providers
    for (const key of Object.keys(settings.providers)) {
      settings.providers[key as keyof typeof settings.providers].enabled = false;
    }
    const reg = new ProviderRegistry(settings);
    const mgr = new ModelManager(reg);
    // Should not throw even with no models
    expect(() => mgr.assignModelsToAgents()).not.toThrow();
  });

  it('assigns live llamacpp model instead of stale saved defaultModel after server swap', async () => {
    const settings = createDefaultProviderSettings();
    settings.providers.ollama.enabled = false;
    settings.providers.llamacpp.enabled = true;
    settings.defaultProvider = 'llamacpp';
    settings.defaultModel = 'unsloth/Qwen3.8-27B-GGUF';

    const reg = new ProviderRegistry(settings);
    const llamacpp = reg.getProvider('llamacpp')!;
    llamacpp.listModels = async () => [
      {
        id: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL',
        displayName: 'Qwen4-35B',
        provider: 'llamacpp',
        supportsTools: true,
        supportsThinking: true,
        contextLength: 65792,
        family: 'qwen4',
        isFree: true,
        metadata: {},
      },
    ];

    const mgr = new ModelManager(reg);
    await mgr.refresh();

    expect(mgr.getAssignment('sisyphus')?.modelName).toBe('unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL');
    expect(mgr.getAssignment('build')?.modelName).toBe('unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL');
  });
});
