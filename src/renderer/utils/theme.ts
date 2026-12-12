/**
 * theme.ts — Catppuccin theme palette manager (Mocha, Macchiato, Frappe, Latte, System)
 * with strict accent-color sanitization so user-configured values can never inject CSS.
 */

export type VibeThemeId = 'mocha' | 'macchiato' | 'frappe' | 'latte' | 'system';
export type ResolvedThemeId = 'mocha' | 'macchiato' | 'frappe' | 'latte';

export interface ThemePalette {
  id: ResolvedThemeId;
  label: string;
  isLight: boolean;
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  borderPrimary: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accentPrimary: string;
  accentPrimaryHover: string;
}

export const DEFAULT_ACCENT_COLOR = '#00CED1';

export const PRESET_ACCENT_COLORS: ReadonlyArray<{ label: string; hex: string }> = [
  { label: 'Cyan (Default)', hex: '#00CED1' },
  { label: 'Mauve', hex: '#CBA6F7' },
  { label: 'Blue', hex: '#89B4FA' },
  { label: 'Green', hex: '#A6E3A1' },
  { label: 'Peach', hex: '#FAB387' },
  { label: 'Pink', hex: '#F5C2E7' },
  { label: 'Red', hex: '#F38BA8' },
];

export const CATPPUCCIN_THEMES: Record<ResolvedThemeId, ThemePalette> = {
  mocha: {
    id: 'mocha',
    label: 'Catppuccin Mocha (Dark)',
    isLight: false,
    bgPrimary: '#1e1e2e',
    bgSecondary: '#181825',
    bgTertiary: '#313244',
    borderPrimary: '#45475a',
    textPrimary: '#cdd6f4',
    textSecondary: '#a6adc8',
    textMuted: '#6c7086',
    accentPrimary: '#cba6f7',
    accentPrimaryHover: '#b4befe',
  },
  macchiato: {
    id: 'macchiato',
    label: 'Catppuccin Macchiato',
    isLight: false,
    bgPrimary: '#24273a',
    bgSecondary: '#1e2030',
    bgTertiary: '#363a4f',
    borderPrimary: '#494d64',
    textPrimary: '#cad3f5',
    textSecondary: '#a5adcb',
    textMuted: '#6e738d',
    accentPrimary: '#c6a0f6',
    accentPrimaryHover: '#b7bdf8',
  },
  frappe: {
    id: 'frappe',
    label: 'Catppuccin Frappe',
    isLight: false,
    bgPrimary: '#303446',
    bgSecondary: '#292c3c',
    bgTertiary: '#414559',
    borderPrimary: '#51576d',
    textPrimary: '#c6d0f5',
    textSecondary: '#a5adce',
    textMuted: '#737994',
    accentPrimary: '#ca9ee6',
    accentPrimaryHover: '#babbf1',
  },
  latte: {
    id: 'latte',
    label: 'Catppuccin Latte (Light)',
    isLight: true,
    bgPrimary: '#eff1f5',
    bgSecondary: '#e6e9ef',
    bgTertiary: '#ccd0da',
    borderPrimary: '#bcc0cc',
    textPrimary: '#4c4f69',
    textSecondary: '#5c5f77',
    textMuted: '#8c8fa1',
    accentPrimary: '#8839ef',
    accentPrimaryHover: '#7287fd',
  },
};

const VALID_THEME_IDS: ReadonlySet<string> = new Set(['mocha', 'macchiato', 'frappe', 'latte', 'system']);
const STRICT_HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** Normalize a theme ID, defaulting unknown values safely to `'mocha'`. */
export function sanitizeThemeId(raw: unknown): VibeThemeId {
  if (typeof raw !== 'string') return 'mocha';
  const normalized = raw.trim().toLowerCase().replace(/^catppuccin-/, '');
  return VALID_THEME_IDS.has(normalized) ? (normalized as VibeThemeId) : 'mocha';
}

/** Strictly validate a 6-digit hex color; rejects CSS injection strings and falls back to default. */
export function sanitizeAccentColor(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_ACCENT_COLOR;
  const trimmed = raw.trim();
  return STRICT_HEX_RE.test(trimmed) ? trimmed.toUpperCase() : DEFAULT_ACCENT_COLOR;
}

/** Resolve `'system'` against OS light/dark preference; concrete themes pass through. */
export function resolveTheme(themeId: VibeThemeId, prefersLight: boolean): ThemePalette {
  const sanitized = sanitizeThemeId(themeId);
  if (sanitized === 'system') {
    return prefersLight ? CATPPUCCIN_THEMES.latte : CATPPUCCIN_THEMES.mocha;
  }
  return CATPPUCCIN_THEMES[sanitized];
}

/** Apply the resolved palette and sanitized accent color to `document.documentElement`. */
export function applyThemeToDocument(themeId: VibeThemeId, accentColor?: string): ThemePalette {
  const prefersLight =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: light)').matches;
  const palette = resolveTheme(themeId, prefersLight);
  const safeAccent = sanitizeAccentColor(accentColor);

  if (typeof document !== 'undefined' && document.documentElement) {
    const root = document.documentElement;
    root.dataset.theme = palette.id;
    root.style.setProperty('--vibe-accent', safeAccent);
    root.style.setProperty('--bg-primary', palette.bgPrimary);
    root.style.setProperty('--bg-secondary', palette.bgSecondary);
    root.style.setProperty('--bg-tertiary', palette.bgTertiary);
    root.style.setProperty('--border-primary', palette.borderPrimary);
    root.style.setProperty('--text-primary', palette.textPrimary);
    root.style.setProperty('--text-secondary', palette.textSecondary);
    root.style.setProperty('--text-muted', palette.textMuted);
    root.style.setProperty('--accent-primary', palette.accentPrimary);
    root.style.setProperty('--accent-primary-hover', palette.accentPrimaryHover);
  }
  return palette;
}
