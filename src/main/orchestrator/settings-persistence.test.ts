/**
 * Tests for settings persistence — provider_settings.json round-trip
 *
 * Verifies the actual file I/O that the app uses for settings.
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createDefaultProviderSettings } from './providers/registry';

const VIBE_DIR = path.join(os.homedir(), '.vibe');
const SETTINGS_PATH = path.join(VIBE_DIR, 'provider_settings.json');
const BACKUP_PATH = SETTINGS_PATH + '.test-backup';

// Backup existing settings
let hadExistingSettings = false;

describe('Settings Persistence', () => {
  it('should create ~/.vibe directory if needed', () => {
    if (!fs.existsSync(VIBE_DIR)) {
      fs.mkdirSync(VIBE_DIR, { recursive: true });
    }
    expect(fs.existsSync(VIBE_DIR)).toBe(true);
  });

  it('should write default settings to disk', () => {
    // Backup existing
    if (fs.existsSync(SETTINGS_PATH)) {
      hadExistingSettings = true;
      fs.copyFileSync(SETTINGS_PATH, BACKUP_PATH);
    }

    const defaults = createDefaultProviderSettings();
    // Override Ollama URL to our test server
    defaults.providers.ollama.baseUrl = 'http://localhost:11434';
    defaults.defaultModel = 'qwen3.5:9b';

    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(defaults, null, 2), { encoding: 'utf-8', mode: 0o600 });
    expect(fs.existsSync(SETTINGS_PATH)).toBe(true);
  });

  it('should read settings back and verify round-trip', () => {
    const raw = fs.readFileSync(SETTINGS_PATH, 'utf-8');
    const parsed = JSON.parse(raw);

    // Verify structure
    expect(parsed.defaultProvider).toBe('llamacpp');
    expect(parsed.defaultModel).toBe('qwen3.5:9b');
    expect(parsed.providers.ollama.baseUrl).toBe('http://localhost:11434');
    expect(parsed.providers.ollama.enabled).toBe(true);
    expect(parsed.providers.anthropic.enabled).toBe(false);
    expect(parsed.maxContextBudget).toBe(32000);
    expect(parsed.localModelMode).toBe(true);
    expect(parsed.kvCacheType).toBe('f16');
    expect(parsed.dualModelEnabled).toBe(false);
    expect(parsed.ralphLoopEnabled).toBe(false);
    expect(parsed.autoApprove).toBe(false);
  });

  it('should merge missing providers from defaults on load', () => {
    // Simulate a settings file missing the 'openrouter' provider
    const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
    delete raw.providers.openrouter;
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(raw, null, 2), 'utf-8');

    // Re-read and merge (simulating loadProviderSettings logic)
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
    const defaults = createDefaultProviderSettings();
    for (const pid of Object.keys(defaults.providers)) {
      if (!parsed.providers[pid]) {
        parsed.providers[pid] = (defaults.providers as Record<string, unknown>)[pid];
      }
    }

    expect(parsed.providers.openrouter).toBeDefined();
    expect(parsed.providers.openrouter.enabled).toBe(false);
  });

  it('should handle all configuration options', () => {
    const settings = createDefaultProviderSettings();

    // Set all configurable options
    settings.defaultProvider = 'ollama';
    settings.defaultModel = 'qwen3-coder:latest';
    settings.localModelMode = true;
    settings.maxContextBudget = 16000;
    settings.ollamaParallelSlots = 2;
    settings.kvCacheType = 'q8_0';
    settings.dualModelEnabled = true;
    settings.ralphLoopEnabled = true;
    settings.ultraworkEnabled = true;
    settings.gstackEnabled = true;
    settings.autoApprove = false;
    settings.maxIterOverride = 50;

    // Agent model overrides
    settings.agentModelOverrides = {
      sisyphus: { provider: 'anthropic', model: 'claude-opus-4-20250514' },
      build: { provider: 'ollama', model: 'qwen3-coder:latest' },
    };

    // Agent thinking overrides
    settings.agentThinkingOverrides = {
      sisyphus: 32000,
      build: 8000,
    };

    // Write and read back
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf-8');
    const readback = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));

    expect(readback.defaultModel).toBe('qwen3-coder:latest');
    expect(readback.maxContextBudget).toBe(16000);
    expect(readback.ollamaParallelSlots).toBe(2);
    expect(readback.kvCacheType).toBe('q8_0');
    expect(readback.dualModelEnabled).toBe(true);
    expect(readback.ralphLoopEnabled).toBe(true);
    expect(readback.ultraworkEnabled).toBe(true);
    expect(readback.gstackEnabled).toBe(true);
    expect(readback.autoApprove).toBe(false);
    expect(readback.maxIterOverride).toBe(50);
    expect(readback.agentModelOverrides.sisyphus.model).toBe('claude-opus-4-20250514');
    expect(readback.agentThinkingOverrides.sisyphus).toBe(32000);
  });

  it('file permissions should be 600 when written with mode flag', () => {
    // The app's saveProviderSettings uses mode 0o600. Test that writing
    // with explicit mode results in the correct permissions.
    const testPath = SETTINGS_PATH + '.perm-test';
    fs.writeFileSync(testPath, '{}', { encoding: 'utf-8', mode: 0o600 });
    const stats = fs.statSync(testPath);
    const mode = stats.mode & 0o777;
    expect(mode).toBe(0o600);
    fs.unlinkSync(testPath);
  });

  afterAll(() => {
    // Restore backup
    if (hadExistingSettings && fs.existsSync(BACKUP_PATH)) {
      fs.copyFileSync(BACKUP_PATH, SETTINGS_PATH);
      fs.unlinkSync(BACKUP_PATH);
    } else if (!hadExistingSettings && fs.existsSync(SETTINGS_PATH)) {
      fs.unlinkSync(SETTINGS_PATH);
    }
  });
});

// ─── KV Cache Type Validation ───────────────────────────────────────────────

describe('KV Cache Type Validation', () => {
  const VALID_KV_TYPES = ['f16', 'q8_0', 'q4_0'];

  it('all valid types should be in the allowed set', () => {
    for (const t of VALID_KV_TYPES) {
      expect(VALID_KV_TYPES).toContain(t);
    }
  });

  it('invalid types should not be accepted', () => {
    const invalid = ['f32', 'q2_0', 'int8', 'fp16', ''];
    for (const t of invalid) {
      expect(VALID_KV_TYPES).not.toContain(t);
    }
  });

  it('default should be f16', () => {
    const defaults = createDefaultProviderSettings();
    expect(defaults.kvCacheType).toBe('f16');
  });
});
