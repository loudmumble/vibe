import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  DEFAULT_AGENT_MAX_ITERATIONS,
  normalizeIterationLimitInput,
  resolveIterationLimit,
  formatIterationLimit,
} from './iteration-limits';
import { getAgent } from './agents';
import type { CustomPersonaConfig } from './custom-personas';
import { createDefaultProviderSettings } from './providers/registry';

describe('iteration-limits', () => {
  it('sets DEFAULT_AGENT_MAX_ITERATIONS to 500 and primary agents to 500', () => {
    expect(DEFAULT_AGENT_MAX_ITERATIONS).toBe(500);
    for (const id of ['build', 'sisyphus', 'atlas', 'coder', 'security', 'plan', 'tutor', 'manus', 'claude-code', 'qwen-code'] as const) {
      expect(getAgent(id).maxIterations).toBe(500);
    }
    expect(getAgent('compaction').maxIterations).toBe(1);
    expect(getAgent('title').maxIterations).toBe(1);
    expect(getAgent('explore').maxIterations).toBe(10);
  });

  it('treats explicit 0 as unlimited (displayMax: 0, budget: Infinity)', () => {
    const res = resolveIterationLimit(0, 500);
    expect(res).toEqual({ displayMax: 0, budget: Infinity, isUnlimited: true });
    expect(formatIterationLimit(res.displayMax)).toBe('∞');
    expect(formatIterationLimit(res.budget)).toBe('∞');
  });

  it('never turns positive fractional limits (< 1) into unlimited', () => {
    expect(normalizeIterationLimitInput(0.5)).toBe(1);
    expect(normalizeIterationLimitInput(0.01)).toBe(1);
    expect(normalizeIterationLimitInput(2.9)).toBe(2);
    expect(normalizeIterationLimitInput(0)).toBe(0);
    expect(normalizeIterationLimitInput(-1)).toBeUndefined();
    expect(resolveIterationLimit(0.5, 500)).toEqual({ displayMax: 1, budget: 1, isUnlimited: false });
  });

  it('falls back to agent default when override is undefined, null, negative, or NaN', () => {
    expect(resolveIterationLimit(undefined, 500)).toEqual({ displayMax: 500, budget: 500, isUnlimited: false });
    expect(resolveIterationLimit(null, 500)).toEqual({ displayMax: 500, budget: 500, isUnlimited: false });
    expect(resolveIterationLimit(-5, 500)).toEqual({ displayMax: 500, budget: 500, isUnlimited: false });
    expect(resolveIterationLimit(Number.NaN, 500)).toEqual({ displayMax: 500, budget: 500, isUnlimited: false });
  });

  it('allows arbitrary large finite step counts without a 10,000 cap', () => {
    const res = resolveIterationLimit(25000, 500);
    expect(res).toEqual({ displayMax: 25000, budget: 25000, isUnlimited: false });
    expect(formatIterationLimit(res.displayMax)).toBe('25000');
  });

  it('supports unlimited fallback (e.g. custom persona with maxIterations=0) and secondary overrides', () => {
    expect(resolveIterationLimit(undefined, 0)).toEqual({ displayMax: 0, budget: Infinity, isUnlimited: true });
    expect(resolveIterationLimit(undefined, 500, 0)).toEqual({ displayMax: 0, budget: Infinity, isUnlimited: true });
    expect(resolveIterationLimit(undefined, 500, 750)).toEqual({ displayMax: 750, budget: 750, isUnlimited: false });
    expect(resolveIterationLimit(0, 500, 20)).toEqual({ displayMax: 0, budget: Infinity, isUnlimited: true });
  });
});

describe('custom persona maxIterations validation', () => {
  let tmpHome: string;
  let origHome: string | undefined;

  const basePersona = (id: string, maxIterations: number): CustomPersonaConfig => ({
    id,
    name: 'Long Horizon',
    description: 'Runs long tasks',
    systemPrompt: 'You are a helpful agent.',
    color: '#cba6f7',
    temperature: 0.2,
    topP: 0.9,
    maxIterations,
    tools: [],
    thinkingBudget: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  beforeEach(() => {
    origHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-persona-iter-'));
    process.env.HOME = tmpHome;
    vi.resetModules();
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    vi.resetModules();
  });

  it('accepts 0 (unlimited) and values above 100 and stores unlimited personas downgrade-safely', async () => {
    const { addCustomPersona, listCustomPersonas } = await import('./custom-personas');
    expect(addCustomPersona(basePersona('custom-unlim-0', 0)).success).toBe(true);
    expect(addCustomPersona(basePersona('custom-unlim-500', 500)).success).toBe(true);
    expect(addCustomPersona(basePersona('custom-unlim-25k', 25000)).success).toBe(true);

    // On disk, unlimited persona stores a positive fallback maxIterations + unlimitedIterations: true
    // so an older binary downgrading doesn't execute a 0-iteration loop.
    const rawOnDisk = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.vibe', 'custom-personas.json'), 'utf-8'),
    ) as Array<{ id: string; maxIterations: number; unlimitedIterations?: boolean }>;
    const onDiskUnlim = rawOnDisk.find((p) => p.id === 'custom-unlim-0');
    expect(onDiskUnlim?.maxIterations).toBe(500);
    expect(onDiskUnlim?.unlimitedIterations).toBe(true);

    // Reloading on this version restores maxIterations: 0 seamlessly.
    const reloaded = listCustomPersonas().find((p) => p.id === 'custom-unlim-0');
    expect(reloaded?.maxIterations).toBe(0);
  });

  it('rejects negative or non-integer values', async () => {
    const { addCustomPersona } = await import('./custom-personas');
    const neg = addCustomPersona(basePersona('custom-neg', -1));
    expect(neg.success).toBe(false);
    const frac = addCustomPersona(basePersona('custom-frac', 1.5));
    expect(frac.success).toBe(false);
  });
});

describe('legacy maxIterOverride=0 settings migration', () => {
  let tmpHome: string;
  let origHome: string | undefined;

  beforeEach(() => {
    origHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-iter-settings-'));
    process.env.HOME = tmpHome;
    vi.resetModules();
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    vi.resetModules();
  });

  it('migrates legacy v1 maxIterOverride: 0 to undefined so upgrades stay on finite default', async () => {
    const vibeDir = path.join(tmpHome, '.vibe');
    fs.mkdirSync(vibeDir, { recursive: true });
    const legacy = createDefaultProviderSettings();
    delete legacy.maxIterOverrideVersion;
    legacy.maxIterOverride = 0;
    fs.writeFileSync(path.join(vibeDir, 'provider_settings.json'), JSON.stringify(legacy), 'utf-8');

    const { loadProviderSettings } = await import('./settings-persistence');
    const loaded = loadProviderSettings();
    expect(loaded.maxIterOverride).toBeUndefined();
    expect(loaded.maxIterOverrideVersion).toBe(2);
  });

  it('preserves v2 maxIterOverride: 0 (explicit unlimited) across save/load round-trip', async () => {
    const { saveProviderSettings, loadProviderSettings } = await import('./settings-persistence');
    const settings = createDefaultProviderSettings();
    settings.maxIterOverride = 0;
    expect(saveProviderSettings(settings)).toBe(true);

    const loaded = loadProviderSettings();
    expect(loaded.maxIterOverride).toBe(0);
    expect(loaded.maxIterOverrideVersion).toBe(2);
  });
});
