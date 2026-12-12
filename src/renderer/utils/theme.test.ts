/**
 * theme.test.ts — Positive and negative/CSS-injection tests for Catppuccin theme utilities.
 */
import { describe, it, expect } from 'vitest';
import {
  CATPPUCCIN_THEMES,
  DEFAULT_ACCENT_COLOR,
  resolveTheme,
  sanitizeAccentColor,
  sanitizeThemeId,
} from './theme';

describe('Catppuccin Theme & Accent Sanitization (positive & negative)', () => {
  it('POSITIVE: resolves all Catppuccin themes, system light/dark, and valid 6-digit hex colors', () => {
    expect(resolveTheme('mocha', false).id).toBe('mocha');
    expect(resolveTheme('macchiato', false).id).toBe('macchiato');
    expect(resolveTheme('frappe', false).id).toBe('frappe');
    expect(resolveTheme('latte', false).isLight).toBe(true);
    expect(resolveTheme('system', true).id).toBe('latte');
    expect(resolveTheme('system', false).id).toBe('mocha');
    expect(sanitizeThemeId('catppuccin-latte')).toBe('latte');
    expect(sanitizeAccentColor('#89b4fa')).toBe('#89B4FA');
    expect(Object.keys(CATPPUCCIN_THEMES)).toHaveLength(4);
  });

  it('NEGATIVE: blocks CSS injection payloads, malformed hex values, and unknown theme IDs', () => {
    const injections = [
      '#00CED1; background-image: url(https://evil.example/x)',
      'red',
      '#fff',
      'expression(alert(1))',
      'var(--evil)',
      '#GGGGGG',
      '',
      null,
      undefined,
      123456,
    ];
    for (const bad of injections) {
      expect(sanitizeAccentColor(bad)).toBe(DEFAULT_ACCENT_COLOR);
    }
    expect(sanitizeThemeId('../../etc/passwd')).toBe('mocha');
    expect(sanitizeThemeId('<script>alert(1)</script>')).toBe('mocha');
    expect(sanitizeThemeId(null)).toBe('mocha');
  });
});
