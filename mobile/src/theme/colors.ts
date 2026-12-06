/**
 * Catppuccin Mocha theme — matches desktop Vibe exactly.
 */
export const colors = {
  // Base
  base: '#1e1e2e',
  mantle: '#181825',
  crust: '#11111b',

  // Surface
  surface0: '#313244',
  surface1: '#45475a',
  surface2: '#585b70',

  // Overlay
  overlay0: '#6c7086',
  overlay1: '#7f849c',
  overlay2: '#9399b2',

  // Text
  text: '#cdd6f4',
  subtext0: '#a6adc8',
  subtext1: '#bac2de',

  // Accent
  mauve: '#cba6f7',
  lavender: '#b4befe',
  blue: '#89b4fa',
  sapphire: '#74c7ec',
  sky: '#89dceb',
  teal: '#94e2d5',
  green: '#a6e3a1',
  yellow: '#f9e2af',
  peach: '#fab387',
  maroon: '#eba0ac',
  red: '#f38ba8',
  rosewater: '#f5e0dc',
  flamingo: '#f2cdcd',
  pink: '#f5c2e7',
} as const;

export type ColorName = keyof typeof colors;
