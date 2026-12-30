/**
 * Settings Navigation Registry — consolidates 13 legacy settings tabs into
 * 6 cohesive categories with instant keyword search and full backward-compatible
 * deep-link routing for every legacy tab ID.
 */

export type LegacySettingsTab =
  | 'editor'
  | 'provider'
  | 'models'
  | 'prompts'
  | 'permissions'
  | 'mcp'
  | 'remote'
  | 'security'
  | 'game'
  | 'about'
  | 'terminal'
  | 'accounts'
  | 'mobile';

export type SettingsCategoryId =
  | 'ai'
  | 'agent'
  | 'safety'
  | 'workspace'
  | 'integrations'
  | 'app';

export interface SettingsSubSection {
  id: LegacySettingsTab;
  label: string;
  icon: string;
  description: string;
  keywords: readonly string[];
}

export interface SettingsCategoryDef {
  id: SettingsCategoryId;
  label: string;
  icon: string;
  subtitle: string;
  sections: readonly SettingsSubSection[];
}

export const SETTINGS_CATEGORIES: readonly SettingsCategoryDef[] = [
  {
    id: 'ai',
    label: 'AI & Models',
    icon: '🤖',
    subtitle: 'Local endpoints, parallel auditors & ComfyUI',
    sections: [
      {
        id: 'provider',
        label: 'Local Endpoints & Providers',
        icon: '🔧',
        description: 'Primary llama-server/Ollama, parallel multi-device local endpoints, ComfyUI & optional cloud APIs',
        keywords: [
          'provider', 'ollama', 'llama', 'llamacpp', 'llama-server', 'local', 'endpoint',
          'multi-device', 'second device', 'parallel', 'auditor', 'lan', 'anthropic', 'claude',
          'openai', 'gpt', 'google', 'gemini', 'antigravity', 'openrouter', 'api key', 'colab',
          'comfyui', 'image', 'engram', 'flash attention', 'context size',
        ],
      },
      {
        id: 'models',
        label: 'Models & Parallel Auditors',
        icon: '🎛️',
        description: 'Default model, concurrent multi-endpoint auditors, dual-model tier routing & KV cache tuning',
        keywords: [
          'model', 'routing', 'auditor', 'parallel', 'review', 'dual', 'tier', 'gpu', 'vram',
          'kv cache', 'compaction', 'context budget', 'temperature', 'max tokens', 'override',
          'best fit', 'fallback', 'thinking',
        ],
      },
    ],
  },
  {
    id: 'agent',
    label: 'Agent & Workflows',
    icon: '🎯',
    subtitle: 'Goals, system prompts & MCP servers',
    sections: [
      {
        id: 'prompts',
        label: 'Goals & Prompts',
        icon: '🎯',
        description: 'Goal workflow gates, geometric reasoner & custom system prompt presets',
        keywords: [
          'goal', 'workflow', 'reasoner', 'prompt', 'system prompt', 'preset', 'persona',
          'template', 'gate',
        ],
      },
      {
        id: 'mcp',
        label: 'MCP Servers',
        icon: '🔌',
        description: 'Model Context Protocol tool servers and external capabilities',
        keywords: ['mcp', 'model context protocol', 'server', 'tools', 'stdio', 'sse', 'plugin'],
      },
    ],
  },
  {
    id: 'safety',
    label: 'Safety & Security',
    icon: '🛡️',
    subtitle: 'Tool approvals, sandboxing & RE tools',
    sections: [
      {
        id: 'permissions',
        label: 'Permissions & Sandbox',
        icon: '🛡️',
        description: 'Approval modes, hardened separate-UID mode, tamper-evident audit ledger, ACL grants & sandbox',
        keywords: [
          'permission', 'approval', 'yolo', 'auto approve', 'sandbox', 'bubblewrap', 'bwrap',
          'docker', 'path jail', 'redact', 'secrets', 'network', 'allowlist',
          'audit', 'ledger', 'tamper', 'hmac', 'retention', 'hardened', 'acl', 'setfacl', 'vibe-agent', 'pin',
        ],
      },
      {
        id: 'security',
        label: 'Security Tools',
        icon: '🔒',
        description: 'Ghidra home path and binary analysis tool detection',
        keywords: ['security', 'ghidra', 'objdump', 'gdb', 'radare', 'binary', 'decompiler', 're'],
      },
    ],
  },
  {
    id: 'workspace',
    label: 'Workspace',
    icon: '📝',
    subtitle: 'Editor, theme, snippets & terminal',
    sections: [
      {
        id: 'editor',
        label: 'Editor & Theme',
        icon: '📝',
        description: 'Catppuccin themes, accent color, font size, tab size, word wrap & snippets',
        keywords: [
          'editor', 'theme', 'catppuccin', 'accent', 'color', 'font', 'tab size', 'word wrap',
          'minimap', 'snippet', 'monaco', 'dark', 'light',
        ],
      },
      {
        id: 'terminal',
        label: 'Terminal & tmux',
        icon: '📟',
        description: 'Shell configuration, VibeMux multiplexer & terminal preferences',
        keywords: ['terminal', 'tmux', 'shell', 'bash', 'zsh', 'pty', 'vibemux', 'font'],
      },
    ],
  },
  {
    id: 'integrations',
    label: 'Integrations',
    icon: '🔗',
    subtitle: 'Email, calendar & remote access (Tailscale / LAN)',
    sections: [
      {
        id: 'accounts',
        label: 'Accounts',
        icon: '📬',
        description: 'Email (IMAP/SMTP) and calendar account connections',
        keywords: ['account', 'email', 'imap', 'smtp', 'calendar', 'google', 'oauth'],
      },
      {
        id: 'remote',
        label: 'Remote Access',
        icon: '🌐',
        description: 'Pair desktop & mobile devices via Tailscale HTTPS or LAN with one-time links & scoped sessions',
        keywords: [
          'remote', 'tailscale', 'https', 'lan', 'mobile', 'phone', 'companion', 'pair',
          'pairing', 'websocket', 'rpc', 'device', 'session', 'environment', 'host', 'token',
        ],
      },
    ],
  },
  {
    id: 'app',
    label: 'App & Progress',
    icon: '⚙️',
    subtitle: 'XP progress & version info',
    sections: [
      {
        id: 'game',
        label: 'Progress & XP',
        icon: '🎮',
        description: 'Tutor progress, skill tree XP, streaks & level reset',
        keywords: ['progress', 'xp', 'level', 'streak', 'game', 'skill tree', 'tutor', 'ctf'],
      },
      {
        id: 'about',
        label: 'About',
        icon: 'ℹ️',
        description: 'Version details, build info & feature overview',
        keywords: ['about', 'version', 'credits', 'help'],
      },
    ],
  },
] as const;

export const LEGACY_TAB_TO_CATEGORY: Record<LegacySettingsTab, SettingsCategoryId> = {
  provider: 'ai',
  models: 'ai',
  prompts: 'agent',
  mcp: 'agent',
  permissions: 'safety',
  security: 'safety',
  editor: 'workspace',
  terminal: 'workspace',
  accounts: 'integrations',
  remote: 'integrations',
  mobile: 'integrations',
  game: 'app',
  about: 'app',
};

export interface SettingsRoute {
  category: SettingsCategoryId;
  subTab: LegacySettingsTab;
}

/**
 * Resolve either a new 6-category ID or any of the legacy tab IDs into a
 * normalized `{ category, subTab }` route. Unknown inputs safely fall back to
 * `{ category: 'ai', subTab: 'provider' }`.
 */
export function resolveSettingsRoute(input: string | null | undefined): SettingsRoute {
  const key = (input ?? '').trim().toLowerCase();
  const matchedCategory = SETTINGS_CATEGORIES.find((c) => c.id === key);
  if (matchedCategory) {
    return {
      category: matchedCategory.id,
      subTab: matchedCategory.sections[0].id,
    };
  }
  if (key === 'mobile') {
    return { category: 'integrations', subTab: 'remote' };
  }
  if (key in LEGACY_TAB_TO_CATEGORY) {
    const subTab = key as LegacySettingsTab;
    return {
      category: LEGACY_TAB_TO_CATEGORY[subTab],
      subTab,
    };
  }
  return { category: 'ai', subTab: 'provider' };
}

export interface SettingsSearchResult {
  categoryId: SettingsCategoryId;
  categoryLabel: string;
  section: SettingsSubSection;
  score: number;
}

/**
 * Search across all settings categories, section labels, descriptions, and keywords.
 * Returns ranked matches (highest score first). Empty/whitespace queries return [].
 */
export function filterSettingsSearch(rawQuery: string): SettingsSearchResult[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const tokens = query.split(/\s+/).filter(Boolean);

  const results: SettingsSearchResult[] = [];
  for (const cat of SETTINGS_CATEGORIES) {
    for (const section of cat.sections) {
      const labelLower = section.label.toLowerCase();
      const descLower = section.description.toLowerCase();
      const catLower = cat.label.toLowerCase();
      const keywordsJoined = section.keywords.join(' ').toLowerCase();
      const haystack = `${labelLower} ${catLower} ${descLower} ${keywordsJoined}`;

      if (!tokens.every((t) => haystack.includes(t))) continue;

      let score = 1;
      if (labelLower.includes(query)) score += 10;
      if (section.keywords.some((k) => k.toLowerCase() === query)) score += 8;
      else if (section.keywords.some((k) => k.toLowerCase().includes(query))) score += 4;
      if (catLower.includes(query)) score += 3;

      results.push({
        categoryId: cat.id,
        categoryLabel: cat.label,
        section,
        score,
      });
    }
  }

  return results.sort((a, b) => b.score - a.score);
}
