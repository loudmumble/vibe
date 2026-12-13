/**
 * PanelIcons — custom line-icon set for the navbar child panels.
 *
 * Hand-authored to match the VibeIcon aesthetic (geometric, rounded, Catppuccin):
 * a single 24×24 grid, 1.6 stroke, round caps/joins, `currentColor` so each icon
 * inherits its group/active color (AI mauve, Research blue, Dev green, Sec red).
 * Replaces the generic emoji glyphs in the navbar. Falls back to the emoji for any
 * id without a custom glyph.
 */
import React from 'react';

type Glyph = React.ReactNode;

// Each glyph is the inner SVG of a 0 0 24 24 viewBox, stroked with currentColor.
const GLYPHS: Record<string, Glyph> = {
  // ── AI ──────────────────────────────────────────────────────────────────────
  agent: (<>
    <path d="M12 2.6 19.5 7v10L12 21.4 4.5 17V7z" />
    <circle cx="12" cy="11" r="2.3" fill="currentColor" stroke="none" />
  </>),
  benchmark: (<>
    <path d="M4 20h16" />
    <path d="M7.5 20v-6M12 20v-11M16.5 20v-8" />
  </>),
  ai: (<>
    <rect x="4" y="5" width="16" height="11" rx="2.5" />
    <path d="M8.5 16l-2.5 3.5V16" />
    <circle cx="9" cy="10.5" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="12" cy="10.5" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="15" cy="10.5" r="0.95" fill="currentColor" stroke="none" />
  </>),
  'persistent-memory': (<>
    <rect x="6" y="6" width="12" height="12" rx="2" />
    <rect x="9.5" y="9.5" width="5" height="5" rx="1" />
    <path d="M9 3.5v2.5M15 3.5v2.5M9 18v2.5M15 18v2.5M3.5 9h2.5M3.5 15h2.5M18 9h2.5M18 15h2.5" />
  </>),
  speckit: (<>
    <path d="M6.5 3h7l4 4v14h-11z" />
    <path d="M13.5 3v4h4" />
    <path d="M9 13l2 2 3.5-3.5" />
  </>),
  media: (<>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <polygon points="10,9.5 15.5,12 10,14.5" fill="currentColor" stroke="none" />
  </>),
  // Library: an open book.
  library: (<>
    <path d="M12 6.5C10.2 5 7.6 4.5 4 4.5v13.5c3.6 0 6.2.5 8 2 1.8-1.5 4.4-2 8-2V4.5c-3.6 0-6.2.5-8 2z" />
    <path d="M12 6.5V20" />
  </>),
  'meta-harness': (<>
    <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" />
    <rect x="8" y="8" width="8" height="8" rx="1.5" />
    <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
  </>),
  settings: (<>
    <circle cx="12" cy="12" r="3.2" />
    <path d="M12 2.8v3M12 18.2v3M21.2 12h-3M5.8 12h-3M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1M18.5 18.5l-2.1-2.1M7.6 7.6 5.5 5.5" />
  </>),

  // ── Research ─────────────────────────────────────────────────────────────────
  manus: (<>
    <circle cx="6.5" cy="8" r="1.7" fill="currentColor" stroke="none" />
    <circle cx="14" cy="6" r="1.7" fill="currentColor" stroke="none" />
    <circle cx="9" cy="14.5" r="1.7" fill="currentColor" stroke="none" />
    <path d="M6.5 8l7.5-2M9 14.5 6.7 9.4M9 14.5 13.6 7.5" />
    <circle cx="16" cy="16" r="3.4" />
    <path d="M18.4 18.4 21 21" />
  </>),
  skilltree: (<>
    <circle cx="12" cy="5" r="2" />
    <circle cx="6" cy="18" r="2" />
    <circle cx="12" cy="18" r="2" />
    <circle cx="18" cy="18" r="2" />
    <path d="M12 7v3M12 10c-3 0-6 1.5-6 6M12 10v6M12 10c3 0 6 1.5 6 6" />
  </>),
  tutor: (<>
    <path d="M3 9l9-4 9 4-9 4z" />
    <path d="M7 11v4.2c0 1.2 2.4 2.3 5 2.3s5-1.1 5-2.3V11" />
    <path d="M21 9v4.5" />
  </>),
  mentor: (<>
    <circle cx="12" cy="12" r="8.2" />
    <path d="M15.2 8.8 13 13l-4.2 2.2L11 11z" fill="currentColor" stroke="none" />
  </>),
  autoresearch: (<>
    <path d="M10 3.5v5.2l-4.6 8a1.8 1.8 0 0 0 1.6 2.8h10a1.8 1.8 0 0 0 1.6-2.8l-4.6-8V3.5" />
    <path d="M8.5 3.5h7M8 15h8" />
    <circle cx="11" cy="16.5" r="0.8" fill="currentColor" stroke="none" />
    <circle cx="14" cy="18" r="0.8" fill="currentColor" stroke="none" />
  </>),
  email: (<>
    <rect x="3" y="6" width="18" height="12" rx="2.4" />
    <path d="M3.5 8l8.5 5.6L20.5 8" />
  </>),
  calendar: (<>
    <rect x="4" y="5" width="16" height="15" rx="2.4" />
    <path d="M4 9.5h16M8.5 3v4M15.5 3v4" />
    <path d="M8 13h2.2M13.8 13H16M8 16.3h2.2" />
  </>),
  archmentor: (<>
    <path d="M3.5 9 12 4.5 20.5 9" />
    <path d="M5.5 9.5v8M10 9.5v8M14 9.5v8M18.5 9.5v8" />
    <path d="M3.5 20.5h17" />
  </>),

  // ── Dev ──────────────────────────────────────────────────────────────────────
  git: (<>
    <circle cx="6.5" cy="5" r="2" />
    <circle cx="6.5" cy="19" r="2" />
    <circle cx="17.5" cy="9" r="2" />
    <path d="M6.5 7v10" />
    <path d="M17.5 11c0 4.5-3.5 5.5-7 5.8" />
  </>),
  tickets: (<>
    <rect x="4" y="4" width="16" height="16" rx="2.4" />
    <path d="M7.5 8.6l1.2 1.2 2-2M13 8.6h4" />
    <path d="M7.5 14.6l1.2 1.2 2-2M13 14.6h4" />
  </>),
  search: (<>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="M15 15l5 5" />
  </>),
  network: (<>
    <circle cx="12" cy="12" r="8.2" />
    <path d="M3.8 12h16.4M12 3.8c2.6 2.6 2.6 13.8 0 16.4M12 3.8c-2.6 2.6-2.6 13.8 0 16.4" />
  </>),
  process: (<>
    <rect x="3" y="5" width="18" height="14" rx="2.4" />
    <path d="M7 10l3 2-3 2M12.5 14H17" />
  </>),
  mojodojo: (<>
    <path d="M18.6 7.2A8 8 0 1 0 20 12" />
    <circle cx="12" cy="12" r="2.1" fill="currentColor" stroke="none" />
  </>),

  // ── Sec ──────────────────────────────────────────────────────────────────────
  crypto: (<>
    <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
    <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
    <circle cx="12" cy="14.8" r="1.3" fill="currentColor" stroke="none" />
    <path d="M12 16v2" />
  </>),
  exploitgen: (<>
    <ellipse cx="12" cy="13.5" rx="4" ry="5" />
    <circle cx="12" cy="7" r="2.4" />
    <path d="M12 9.5v8" />
    <path d="M8 12 4.8 11M8 15H4.6M8 17.6 5 18.8M16 12l3.2-1M16 15h3.4M16 17.6 19 18.8M10.3 5.4 8.8 3.4M13.7 5.4 15.2 3.4" />
  </>),
  sql: (<>
    <ellipse cx="12" cy="6" rx="6" ry="2.5" />
    <path d="M6 6v12c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V6" />
    <path d="M6 12c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5" />
  </>),
  jwt: (<>
    <rect x="3" y="6.5" width="18" height="11" rx="2.2" />
    <rect x="6" y="9.5" width="3.2" height="5" rx="0.6" />
    <path d="M11.5 11h6.5M11.5 14h4.5" />
  </>),
  challenges: (<>
    <path d="M8 4h8v3.5a4 4 0 0 1-8 0z" />
    <path d="M8 5H5.2a2.8 2.8 0 0 0 3 4M16 5h2.8a2.8 2.8 0 0 1-3 4" />
    <path d="M12 11.5V16M9 20h6M10 20l.6-4h2.8l.6 4" />
  </>),
};

interface PanelIconProps { id: string; size?: number; className?: string; /** emoji fallback */ fallback?: string; }

export const PanelIcon: React.FC<PanelIconProps> = ({ id, size = 14, className = '', fallback }) => {
  const glyph = GLYPHS[id];
  if (!glyph) {
    // No custom glyph — render the emoji fallback so nothing is ever blank.
    return fallback ? <span className={className} style={{ fontSize: size }}>{fallback}</span> : null;
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {glyph}
    </svg>
  );
};

export default PanelIcon;
