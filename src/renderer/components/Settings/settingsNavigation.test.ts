import { describe, it, expect } from 'vitest';
import {
  LEGACY_TAB_TO_CATEGORY,
  SETTINGS_CATEGORIES,
  filterSettingsSearch,
  resolveSettingsRoute,
  type LegacySettingsTab,
} from './settingsNavigation';

const VISIBLE_SECTION_IDS: LegacySettingsTab[] = [
  'provider',
  'models',
  'prompts',
  'editor',
  'terminal',
  'accounts',
  'permissions',
  'mcp',
  'remote',
  'security',
  'game',
  'about',
];

describe('settingsNavigation', () => {
  it('maps every visible settings section into exactly one of the 6 categories without orphans or duplicates', () => {
    expect(SETTINGS_CATEGORIES).toHaveLength(6);

    const seen = new Map<string, string>();
    for (const cat of SETTINGS_CATEGORIES) {
      expect(cat.sections.length).toBeGreaterThan(0);
      for (const sec of cat.sections) {
        expect(seen.has(sec.id)).toBe(false);
        seen.set(sec.id, cat.id);
        expect(LEGACY_TAB_TO_CATEGORY[sec.id]).toBe(cat.id);
      }
    }

    for (const sectionId of VISIBLE_SECTION_IDS) {
      expect(seen.has(sectionId)).toBe(true);
    }
    expect(seen.size).toBe(VISIBLE_SECTION_IDS.length);
  });

  it('resolves both new category IDs and legacy tab IDs accurately (including mobile -> unified remote)', () => {
    expect(resolveSettingsRoute('ai')).toEqual({ category: 'ai', subTab: 'provider' });
    expect(resolveSettingsRoute('safety')).toEqual({ category: 'safety', subTab: 'permissions' });
    expect(resolveSettingsRoute('models')).toEqual({ category: 'ai', subTab: 'models' });
    expect(resolveSettingsRoute('security')).toEqual({ category: 'safety', subTab: 'security' });
    expect(resolveSettingsRoute('mobile')).toEqual({ category: 'integrations', subTab: 'remote' });
    expect(resolveSettingsRoute('remote')).toEqual({ category: 'integrations', subTab: 'remote' });
    expect(resolveSettingsRoute('about')).toEqual({ category: 'app', subTab: 'about' });
  });

  it('falls back safely to AI Providers for unknown or empty route inputs', () => {
    expect(resolveSettingsRoute('')).toEqual({ category: 'ai', subTab: 'provider' });
    expect(resolveSettingsRoute(null)).toEqual({ category: 'ai', subTab: 'provider' });
    expect(resolveSettingsRoute('nonexistent-tab')).toEqual({ category: 'ai', subTab: 'provider' });
  });

  it('finds matching settings sections via instant multi-token keyword search', () => {
    const comfy = filterSettingsSearch('comfyui');
    expect(comfy.length).toBeGreaterThan(0);
    expect(comfy[0].section.id).toBe('provider');

    const dualGpu = filterSettingsSearch('dual tier');
    expect(dualGpu.length).toBeGreaterThan(0);
    expect(dualGpu[0].section.id).toBe('models');

    const bwrap = filterSettingsSearch('bubblewrap');
    expect(bwrap.length).toBeGreaterThan(0);
    expect(bwrap[0].section.id).toBe('permissions');

    const secondDevice = filterSettingsSearch('multi-device');
    expect(secondDevice.length).toBeGreaterThan(0);
    expect(secondDevice[0].section.id).toBe('provider');

    const theme = filterSettingsSearch('catppuccin');
    expect(theme.length).toBeGreaterThan(0);
    expect(theme[0].section.id).toBe('editor');

    const parallelAuditor = filterSettingsSearch('parallel auditor');
    expect(parallelAuditor.length).toBeGreaterThan(0);
    expect(['models', 'provider']).toContain(parallelAuditor[0].section.id);

    const tailscale = filterSettingsSearch('tailscale');
    expect(tailscale.length).toBeGreaterThan(0);
    expect(tailscale[0].section.id).toBe('remote');
    expect(tailscale[0].section.label).toBe('Remote Access');

    const appCat = SETTINGS_CATEGORIES.find((c) => c.id === 'app');
    const aboutSec = appCat?.sections.find((s) => s.id === 'about');
    expect(aboutSec?.label).toBe('About');
  });

  it('returns empty array for empty, whitespace, or non-matching queries', () => {
    expect(filterSettingsSearch('')).toEqual([]);
    expect(filterSettingsSearch('   ')).toEqual([]);
    expect(filterSettingsSearch('xyznonexistentsetting123')).toEqual([]);
  });
});
