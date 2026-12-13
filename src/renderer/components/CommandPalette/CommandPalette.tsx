import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useEditorStore } from '../../stores/editorStore';

interface CommandItem {
  id: string;
  icon: string;
  label: string;
  description: string;
  shortcut?: string;
  category: 'panel' | 'command' | 'ai-suggested';
  action: () => void;
}

interface CommandPaletteProps {
  onSwitchBottomPanel: (panel: string) => void;
  onSwitchRightPanel: (panel: string) => void;
  onShowBottom: () => void;
  onNewFile: () => void;
  onOpenFile: () => void;
  onOpenChange?: (open: boolean) => void;
}

/** Generate AI-suggested commands based on the current file type and recent activity */
function getContextSuggestions(
  activeFileLang: string | null,
  activeFileName: string | null,
  activeFilePath: string | null,
  onSwitchBottomPanel: (p: string) => void,
  onSwitchRightPanel: (p: string) => void,
  onShowBottom: () => void,
): CommandItem[] {
  const suggestions: CommandItem[] = [];

  if (!activeFileLang && !activeFileName) return suggestions;

  const lang = activeFileLang?.toLowerCase() ?? '';
  const name = activeFileName?.toLowerCase() ?? '';

  const runCurrentInTerminal = (command?: string) => {
    onShowBottom();
    onSwitchBottomPanel('terminal');
    if (activeFilePath || command) {
      window.dispatchEvent(
        new CustomEvent('vibe:run-in-terminal', {
          detail: command ? { command, filePath: activeFilePath ?? undefined } : { filePath: activeFilePath ?? undefined },
        }),
      );
    }
  };

  // Python exploit / pwntools
  if (lang === 'python' || name.endsWith('.py')) {
    suggestions.push({
      id: 'ctx-run-python',
      icon: '\u{1F40D}',
      label: 'Run Python Script',
      description: 'Execute current file in terminal',
      category: 'ai-suggested',
      action: () => runCurrentInTerminal(),
    });
    if (name.includes('exploit') || name.includes('pwn') || name.includes('solve')) {
      suggestions.push(
        {
          id: 'ctx-gdb',
          icon: '\u{1F41E}',
          label: 'Debug with GDB',
          description: 'Open GDB panel for exploit debugging',
          category: 'ai-suggested',
          action: () => { onShowBottom(); onSwitchBottomPanel('debugger'); },
        },
        {
          id: 'ctx-rop',
          icon: '\u26D3\uFE0F',
          label: 'Build ROP Chain',
          description: 'Open ROP chain builder',
          category: 'ai-suggested',
          action: () => { onShowBottom(); onSwitchBottomPanel('rop'); },
        },
        {
          id: 'ctx-exploit-gen',
          icon: '\u{1F4A3}',
          label: 'Generate Exploit Template',
          description: 'AI-powered exploit generation',
          category: 'ai-suggested',
          action: () => onSwitchRightPanel('exploitgen'),
        },
      );
    }
  }

  // C/C++/Assembly — binary analysis
  if (['c', 'cpp', 'asm'].includes(lang) || ['.c', '.cpp', '.h', '.s', '.asm'].some(ext => name.endsWith(ext))) {
    suggestions.push(
      {
        id: 'ctx-compile',
        icon: '\u{1F527}',
        label: 'Compile & Analyze',
        description: 'Open terminal to compile, then decompile result',
        category: 'ai-suggested',
        action: () => { onShowBottom(); onSwitchBottomPanel('terminal'); },
      },
      {
        id: 'ctx-decompile',
        icon: '\u{1F50D}',
        label: 'Decompile Binary',
        description: 'Open decompiler panel',
        category: 'ai-suggested',
        action: () => { onShowBottom(); onSwitchBottomPanel('decompiler'); },
      },
      {
        id: 'ctx-hex',
        icon: '\u{1F522}',
        label: 'View in Hex',
        description: 'Open hex viewer',
        category: 'ai-suggested',
        action: () => { onShowBottom(); onSwitchBottomPanel('hex'); },
      },
    );
  }

  // SQL files
  if (lang === 'sql' || name.endsWith('.sql')) {
    suggestions.push({
      id: 'ctx-sqli',
      icon: '\u{1F489}',
      label: 'SQL Injection Helper',
      description: 'Open SQLi payload library',
      category: 'ai-suggested',
      action: () => onSwitchRightPanel('sql'),
    });
  }

  // Shell scripts
  if (['shell', 'bash'].includes(lang) || ['.sh', '.bash', '.zsh'].some(ext => name.endsWith(ext))) {
    suggestions.push({
      id: 'ctx-run-shell',
      icon: '\u{1F5A5}\uFE0F',
      label: 'Run Shell Script',
      description: 'Execute in terminal',
      category: 'ai-suggested',
      action: () => runCurrentInTerminal(),
    });
  }

  // Rust
  if (lang === 'rust' || name.endsWith('.rs')) {
    suggestions.push({
      id: 'ctx-cargo',
      icon: '\u{1F980}',
      label: 'Cargo Build & Run',
      description: 'Run cargo run in terminal',
      category: 'ai-suggested',
      action: () => runCurrentInTerminal('cargo run'),
    });
  }

  // JSON — might be config/JWT
  if (lang === 'json' || name.endsWith('.json')) {
    suggestions.push({
      id: 'ctx-jwt',
      icon: '\u{1F3AB}',
      label: 'JWT Decoder',
      description: 'Decode JWT tokens',
      category: 'ai-suggested',
      action: () => onSwitchRightPanel('jwt'),
    });
  }

  // Always suggest AI assistance — pre-populate prompt with active file
  suggestions.push({
    id: 'ctx-ai-explain',
    icon: '\u{1F916}',
    label: 'Explain Current File',
    description: 'Ask AI to explain this code',
    category: 'ai-suggested',
    action: () => {
      const af = useEditorStore.getState().getActiveFile();
      onSwitchRightPanel('agent');
      if (af) {
        const prompt = `Explain what \`${af.path || af.name}\` does:\n\n\`\`\`${af.language}\n${af.content.slice(0, 4000)}\n\`\`\``;
        window.dispatchEvent(new CustomEvent('vibe:agent-prompt', { detail: { prompt } }));
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('vibe:agent-prompt', { detail: { prompt } }));
        }, 120);
      }
    },
  });

  return suggestions;
}

const CommandPalette: React.FC<CommandPaletteProps> = ({
  onSwitchBottomPanel,
  onSwitchRightPanel,
  onShowBottom,
  onNewFile,
  onOpenFile,
  onOpenChange,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  // Primitive selectors prevent re-rendering CommandPalette on every editor keystroke
  const activeFileLang = useEditorStore(s => s.files.find(f => f.id === s.activeFileId)?.language ?? null);
  const activeFileName = useEditorStore(s => s.files.find(f => f.id === s.activeFileId)?.name ?? null);
  const activeFilePath = useEditorStore(s => s.files.find(f => f.id === s.activeFileId)?.path ?? null);

  const contextSuggestions = useMemo(() =>
    getContextSuggestions(
      activeFileLang,
      activeFileName,
      activeFilePath,
      onSwitchBottomPanel,
      onSwitchRightPanel,
      onShowBottom,
    ),
    [activeFileLang, activeFileName, activeFilePath, onSwitchBottomPanel, onSwitchRightPanel, onShowBottom],
  );

  const commands: CommandItem[] = useMemo(() => [
    // AI-suggested context-aware commands (shown first)
    ...contextSuggestions,
    // Right panel switches (all 27 RIGHT_TABS from App.tsx)
    { id: 'panel-agent',             icon: '🤖',   label: 'Agent Panel',          description: 'Open autonomous AI agent',                 category: 'panel', action: () => onSwitchRightPanel('agent') },
    { id: 'panel-benchmark',         icon: '📊',   label: 'Benchmark',            description: 'Open model benchmark panel',               category: 'panel', action: () => onSwitchRightPanel('benchmark') },
    { id: 'panel-ai',                icon: '💬',   label: 'Chat AI',              description: 'Open AI chat panel',                       category: 'panel', action: () => onSwitchRightPanel('ai') },
    { id: 'panel-exploitgen',        icon: '💣',   label: 'Exploit Generator',    description: 'AI exploit generation assistant',          category: 'panel', action: () => onSwitchRightPanel('exploitgen') },
    { id: 'panel-skills',            icon: '🌳',   label: 'Skill Tree',           description: 'Open skill tree',                          category: 'panel', action: () => onSwitchRightPanel('skilltree') },
    { id: 'panel-challenges',        icon: '🏆',   label: 'Challenges',           description: 'Open CTF challenges',                      category: 'panel', action: () => onSwitchRightPanel('challenges') },
    { id: 'panel-git',               icon: '⏷',    label: 'Git',                  description: 'Open git panel',                           category: 'panel', action: () => onSwitchRightPanel('git') },
    { id: 'panel-tickets',           icon: '📋',   label: 'TaskTracker',          description: 'Open task tracker / tickets panel',        category: 'panel', action: () => onSwitchRightPanel('tickets') },
    { id: 'panel-search',            icon: '🔎',   label: 'Search',               description: 'Search across project',                    category: 'panel', action: () => onSwitchRightPanel('search') },
    { id: 'panel-crypto',            icon: '🔐',   label: 'Crypto Tools',         description: 'Open CTF crypto tools panel',              category: 'panel', action: () => onSwitchRightPanel('crypto') },
    { id: 'panel-manus',             icon: '🧠',   label: 'Manus Deep Research',  description: 'Open Manus deep research panel',           category: 'panel', action: () => onSwitchRightPanel('manus') },
    { id: 'panel-autoresearch',      icon: '🔬',   label: 'AutoResearch',         description: 'Open autonomous research panel',           category: 'panel', action: () => onSwitchRightPanel('autoresearch') },
    { id: 'panel-process',           icon: '💻',   label: 'Process Manager',      description: 'Inspect and manage system processes',      category: 'panel', action: () => onSwitchRightPanel('process') },
    { id: 'panel-network',           icon: '🌐',   label: 'Network Analyzer',     description: 'Analyze network traffic and connections',  category: 'panel', action: () => onSwitchRightPanel('network') },
    { id: 'panel-sql',               icon: '💉',   label: 'SQL Injection Helper', description: 'Open SQLi payload library and sqlmap UI',  category: 'panel', action: () => onSwitchRightPanel('sql') },
    { id: 'panel-jwt',               icon: '🎟️',  label: 'JWT Decoder',          description: 'Decode and inspect JWT tokens',            category: 'panel', action: () => onSwitchRightPanel('jwt') },
    { id: 'panel-tutor',             icon: '🎓',   label: 'AI Tutor',             description: 'Open interactive AI tutor panel',          category: 'panel', action: () => onSwitchRightPanel('tutor') },
    { id: 'panel-mentor',            icon: '👨‍🏫', label: 'Mentor',               description: 'Open mentor mode panel',                   category: 'panel', action: () => onSwitchRightPanel('mentor') },
    { id: 'panel-persistent-memory', icon: '🧠',   label: 'Persistent Memory',    description: 'View and manage persistent agent memory',  category: 'panel', action: () => onSwitchRightPanel('persistent-memory') },
    { id: 'panel-speckit',           icon: '🧭',   label: 'Workflows',            description: 'Open Workflows (Spec-Kit, ICM Architect, Engineering)', category: 'panel', action: () => onSwitchRightPanel('speckit') },
    { id: 'panel-media',             icon: '🎬',   label: 'Media Studio',         description: 'Open ComfyUI Image & Video Studio + FFmpeg Editor',    category: 'panel', action: () => onSwitchRightPanel('media') },
    { id: 'panel-library',           icon: '📚',   label: 'Library',              description: 'Open saved notes and research library',    category: 'panel', action: () => onSwitchRightPanel('library') },
    { id: 'panel-mojodojo',          icon: '🥋',   label: 'MojoDojo',             description: 'Open MojoDojo training panel',             category: 'panel', action: () => onSwitchRightPanel('mojodojo') },
    { id: 'panel-meta-harness',      icon: '🧪',   label: 'Meta-Harness',         description: 'Open Meta-Harness evaluation panel',       category: 'panel', action: () => onSwitchRightPanel('meta-harness') },
    { id: 'panel-settings',          icon: '⚙️',  label: 'Settings',             description: 'Open settings',                            category: 'panel', action: () => onSwitchRightPanel('settings') },
    { id: 'panel-email',             icon: '✉️',  label: 'Email',                description: 'Open email panel',                         category: 'panel', action: () => onSwitchRightPanel('email') },
    { id: 'panel-calendar',          icon: '📅',   label: 'Calendar',             description: 'Open calendar panel',                      category: 'panel', action: () => onSwitchRightPanel('calendar') },
    { id: 'panel-archmentor',        icon: '🏛️',  label: 'Arch Mentor',          description: 'Open architecture mentor panel',           category: 'panel', action: () => onSwitchRightPanel('archmentor') },
    // Bottom panel switches (all 11 BOTTOM_TABS from App.tsx)
    { id: 'panel-terminal',          icon: '⌨️',  label: 'Terminal',             description: 'Open terminal',                            category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('terminal'); } },
    { id: 'panel-decompiler',        icon: '🔍',   label: 'Decompiler',           description: 'Open decompiler',                          category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('decompiler'); } },
    { id: 'panel-exploit',           icon: '💥',   label: 'Exploitation',         description: 'Open exploitation panel',                  category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('exploitation'); } },
    { id: 'panel-gdb',               icon: '🐞',   label: 'GDB Debugger',         description: 'Open GDB panel',                           category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('debugger'); } },
    { id: 'panel-hex',               icon: '🔢',   label: 'Hex Viewer',           description: 'Open hex viewer',                          category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('hex'); } },
    { id: 'panel-rop',               icon: '⛓️',  label: 'ROP Chain Builder',    description: 'Open ROP chain builder',                   category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('rop'); } },
    { id: 'panel-format',            icon: '📝',   label: 'Format String Helper', description: 'Open format string exploit helper',        category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('format'); } },
    { id: 'panel-shellcode',         icon: '💉',   label: 'Shellcode Launcher',   description: 'Open shellcode generator and launcher',    category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('shellcode'); } },
    { id: 'panel-memory',            icon: '🧠',   label: 'Memory Viewer',        description: 'Open process memory viewer',               category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('memory'); } },
    { id: 'panel-heap',              icon: '🏗️',  label: 'Heap Visualizer',      description: 'Visualize heap chunks',                    category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('heap'); } },
    { id: 'panel-callgraph',         icon: '📊',   label: 'Call Graph',           description: 'View binary call graph',                   category: 'panel', action: () => { onShowBottom(); onSwitchBottomPanel('callgraph'); } },
    // Commands
    { id: 'cmd-newfile',             icon: '📄',   label: 'New File',             description: 'Create a new empty file',                  category: 'command', shortcut: 'Ctrl+N', action: onNewFile },
    { id: 'cmd-openfile',            icon: '📂',   label: 'Open File',            description: 'Open a file from disk',                    category: 'command', shortcut: 'Ctrl+O', action: onOpenFile },
  ], [contextSuggestions, onSwitchBottomPanel, onSwitchRightPanel, onShowBottom, onNewFile, onOpenFile]);

  const RECENT_STORAGE_KEY = 'vibe-command-palette-recent';
  const [recentIds, setRecentIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(RECENT_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, 6) : [];
    } catch {
      return [];
    }
  });
  const [toolStatus, setToolStatus] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    window.electronAPI?.detectTools?.().then((res) => {
      if (cancelled || !res?.success || !res.tools) return;
      const map: Record<string, boolean> = {};
      const entries = res.tools as unknown as Record<string, { found?: boolean }>;
      for (const [k, v] of Object.entries(entries)) {
        map[k] = Boolean(v?.found);
      }
      setToolStatus(map);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [isOpen]);

  const COMMAND_TOOL_REQUIREMENT: Record<string, { bin: string; label: string }> = {
    'panel-gdb': { bin: 'gdb', label: 'gdb' },
    'ctx-gdb': { bin: 'gdb', label: 'gdb' },
    'panel-decompiler': { bin: 'ghidra', label: 'ghidra' },
    'ctx-decompile': { bin: 'ghidra', label: 'ghidra' },
    'panel-rop': { bin: 'r2', label: 'r2' },
    'ctx-rop': { bin: 'r2', label: 'r2' },
  };

  const orderedCommands = useMemo(() => {
    if (query.trim()) {
      const q = query.toLowerCase();
      return commands.filter(c =>
        c.label.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q)
      );
    }
    if (recentIds.length === 0) return commands;
    const byId = new Map(commands.map((c) => [c.id, c]));
    const recents = recentIds.map((id) => byId.get(id)).filter((c): c is CommandItem => Boolean(c));
    const recentSet = new Set(recents.map((c) => c.id));
    return [...recents, ...commands.filter((c) => !recentSet.has(c.id))];
  }, [commands, query, recentIds]);

  const filtered = orderedCommands;

  const open = useCallback(() => {
    setIsOpen(true);
    setQuery('');
    setSelectedIndex(0);
    setTimeout(() => inputRef.current?.focus(), 50);
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
    setQuery('');
  }, []);

  const activate = useCallback((item: CommandItem) => {
    setRecentIds((prev) => {
      const next = [item.id, ...prev.filter((id) => id !== item.id)].slice(0, 6);
      try { localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
    item.action();
    close();
  }, [close]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Ctrl+Shift+P — toggle command palette
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        if (isOpen) close();
        else open();
        return;
      }
      if (!isOpen) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); setSelectedIndex(i => Math.min(i + 1, filtered.length - 1)); }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSelectedIndex(i => Math.max(i - 1, 0)); }
      if (e.key === 'Enter') { e.preventDefault(); if (filtered[selectedIndex]) activate(filtered[selectedIndex]); }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [isOpen, open, close, activate, filtered, selectedIndex]);

  useEffect(() => { setSelectedIndex(0); }, [query]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-start justify-center z-50 pt-24"
      onClick={close}
    >
      <div
        className="bg-crust border border-surface1 rounded-xl shadow-2xl w-full max-w-lg mx-4 overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-4 py-3 border-b border-surface0">
          <span className="text-subtext0">{'\u{1F50E}'}</span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search panels, commands..."
            className="flex-1 bg-transparent text-text text-sm outline-none placeholder-subtext0"
          />
          <kbd className="text-xs text-subtext0 bg-surface0 px-1.5 py-0.5 rounded">Esc</kbd>
        </div>
        <div className="max-h-80 overflow-y-auto py-1">
          {filtered.length === 0 ? (
            <div className="text-center text-subtext0 text-sm py-6">No results</div>
          ) : (
            filtered.map((item, idx) => {
              const isRecent = !query.trim() && recentIds.includes(item.id);
              const req = COMMAND_TOOL_REQUIREMENT[item.id];
              const reqChecked = req && req.bin in toolStatus;
              const reqFound = req ? toolStatus[req.bin] : true;
              return (
                <button
                  key={item.id}
                  className={`w-full flex items-center gap-3 px-4 py-2.5 text-left hover:bg-surface0 transition-colors ${idx === selectedIndex ? 'bg-surface0' : ''}`}
                  onClick={() => activate(item)}
                >
                  <span className="flex-shrink-0 w-5 text-center">{item.icon}</span>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm text-text flex items-center gap-1.5">
                      <span>{item.label}</span>
                      {isRecent && (
                        <span className="text-[10px] px-1 py-0.2 rounded bg-blue/15 text-blue">Recent</span>
                      )}
                    </div>
                    <div className="text-xs text-subtext0 truncate">{item.description}</div>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {reqChecked && (
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${
                          reqFound ? 'bg-green/15 text-green' : 'bg-yellow/15 text-yellow'
                        }`}
                        title={reqFound ? `${req.label} detected on PATH` : `${req.label} not found on PATH`}
                      >
                        {reqFound ? `✓ ${req.label}` : `! ${req.label}`}
                      </span>
                    )}
                    {item.shortcut && (
                      <kbd className="text-xs text-subtext0 bg-surface1 px-1.5 py-0.5 rounded">{item.shortcut}</kbd>
                    )}
                    <span className={`text-xs px-1.5 py-0.5 rounded ${
                      item.category === 'ai-suggested'
                        ? 'bg-mauve/20 text-mauve'
                        : 'bg-surface0 text-subtext0'
                    }`}>
                      {item.category === 'ai-suggested' ? '\u{1F916} AI' : item.category === 'panel' ? 'Panel' : 'Cmd'}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
        <div className="border-t border-surface0 px-4 py-2 flex items-center gap-4 text-xs text-subtext0">
          <span>{'\u2191\u2193'} Navigate</span>
          <span>{'\u21B5'} Select</span>
          <span>Esc Close</span>
          <span className="ml-auto">Ctrl+Shift+P</span>
        </div>
      </div>
    </div>
  );
};

export default CommandPalette;
