import { logger } from '../utils/logger';
const log = logger;
import React, { useState, useEffect, useRef } from 'react';
import { useOrchestratorStore } from '../stores/orchestratorStore';
import type { SessionInfo } from '../stores/orchestratorStore';
import { VibeIcon } from './VibeIcon';

function formatRelativeDate(dateStr: string): string {
  try {
    const d = new Date(dateStr);
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    const diffMins = Math.floor(diffMs / (1000 * 60));
    const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    if (diffMins < 1) return 'just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays === 1) return 'yesterday';
    if (diffDays < 7) return `${diffDays}d ago`;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch (_e: unknown) {
    return '';
  }
}

function projectNameFromPath(p: string): string {
  if (!p) return 'Unlinked';
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}

interface SessionRowProps {
  session: SessionInfo;
  isActive: boolean;
  isSelected: boolean;
  showProjectBadge?: boolean;
  onSelect: () => void;
  onHover: () => void;
}

const SessionRow: React.FC<SessionRowProps> = ({
  session,
  isActive,
  isSelected,
  showProjectBadge = false,
  onSelect,
  onHover,
}) => {
  const displayName = session.name ?? session.firstMessage ?? session.id;
  const preview = session.firstMessage ?? '';
  const showPreview = preview && displayName !== preview && preview.length > 0;

  return (
    <button
      onClick={onSelect}
      onMouseEnter={onHover}
      className={`w-full text-left px-3 py-2 rounded-lg transition-colors ${
        isSelected
          ? 'bg-surface1 text-text'
          : 'text-subtext0 hover:bg-surface0 hover:text-text'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span
          className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
            isActive ? 'bg-green' : 'bg-overlay0'
          }`}
        />
        <span className="text-xs font-medium text-text truncate flex-1 min-w-0">
          {displayName.slice(0, 72)}
        </span>
        {showProjectBadge && session.cwd && (
          <span
            className="text-[10px] px-1.5 py-0.5 rounded bg-surface0 border border-surface1 text-subtext0 flex-shrink-0 max-w-[110px] truncate"
            title={session.cwd}
          >
            📁 {projectNameFromPath(session.cwd)}
          </span>
        )}
        <span className="text-[10px] text-subtext0 flex-shrink-0 tabular-nums">
          {formatRelativeDate(session.modified)}
        </span>
        <span className="text-[10px] text-overlay0 flex-shrink-0 tabular-nums">
          {session.messageCount}msg
        </span>
      </div>
      {showPreview && (
        <p className="text-[10px] text-overlay0 truncate pl-3.5 mt-0.5">
          {preview.slice(0, 80)}
        </p>
      )}
    </button>
  );
};

const SessionSwitcher: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [groupByProject, setGroupByProject] = useState(true);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const sessions = useOrchestratorStore(s => s.sessions);
  const loadSession = useOrchestratorStore(s => s.loadSession);
  const loadSessions = useOrchestratorStore(s => s.loadSessions);
  const newSession = useOrchestratorStore(s => s.newSession);
  const clearSessions = useOrchestratorStore(s => s.clearSessions);
  const activeSessionId = useOrchestratorStore(s => s.activeSessionId);
  const activeCwd = useOrchestratorStore(s => s.cwd);

  const inputRef = useRef<HTMLInputElement>(null);

  // Register Ctrl+Alt+S keyboard shortcut — cleanup on unmount
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        setOpen(prev => !prev);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // On open: refresh sessions list, reset UI state
  useEffect(() => {
    if (open) {
      loadSessions().catch((err: unknown) => {
        log.error('[SessionSwitcher] loadSessions failed:', err);
      });
      setQuery('');
      setSelectedIdx(0);
    }
  }, [open, loadSessions]);

  // Focus search input when opened
  useEffect(() => {
    if (open && inputRef.current) {
      inputRef.current.focus();
    }
  }, [open]);

  // Sorted (most recently modified first), then filtered, up to 50 recent sessions
  const filtered = sessions
    .slice()
    .sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime())
    .filter(s => {
      if (!query) return true;
      const q = query.toLowerCase();
      return (
        (s.name?.toLowerCase().includes(q)) ||
        (s.firstMessage?.toLowerCase().includes(q)) ||
        s.cwd.toLowerCase().includes(q)
      );
    })
    .slice(0, 50);

  // Build project groups (pin active project first)
  const groupedProjects = (() => {
    const map = new Map<string, SessionInfo[]>();
    for (const s of filtered) {
      const key = s.cwd?.trim() || '__unlinked__';
      const arr = map.get(key) ?? [];
      arr.push(s);
      map.set(key, arr);
    }
    const groups = Array.from(map.entries()).map(([projectPath, items]) => ({
      projectPath,
      label: projectPath === '__unlinked__' ? 'Unlinked Sessions' : projectNameFromPath(projectPath),
      items,
      isActiveProject: Boolean(activeCwd && projectPath === activeCwd),
    }));
    groups.sort((a, b) => {
      if (a.isActiveProject !== b.isActiveProject) return a.isActiveProject ? -1 : 1;
      const aTime = new Date(a.items[0]?.modified ?? 0).getTime();
      const bTime = new Date(b.items[0]?.modified ?? 0).getTime();
      return bTime - aTime;
    });
    return groups;
  })();

  const flatOrdered = groupByProject && !query
    ? groupedProjects.flatMap(g => (collapsedProjects[g.projectPath] ? [] : g.items))
    : filtered;

  // Clamp selectedIdx when list shrinks
  const clampedIdx = Math.min(selectedIdx, Math.max(0, flatOrdered.length - 1));

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setSelectedIdx(i => Math.min(i + 1, flatOrdered.length - 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setSelectedIdx(i => Math.max(i - 1, 0));
        break;
      case 'Enter': {
        e.preventDefault();
        const s = flatOrdered[clampedIdx];
        if (s) {
          loadSession(s.id).catch((err: unknown) => {
            log.error('[SessionSwitcher] loadSession failed:', err);
          });
          setOpen(false);
        }
        break;
      }
      case 'Escape':
        e.preventDefault();
        setOpen(false);
        break;
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-20"
      onClick={() => setOpen(false)}
      role="dialog"
      aria-modal="true"
      aria-label="Session Quick-Switcher"
    >
      {/* Dimmed backdrop */}
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" />

      {/* Modal */}
      <div
        className="relative bg-mantle border border-surface1 rounded-xl shadow-2xl w-[620px] max-h-[560px] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-surface0 flex items-center gap-2.5 flex-shrink-0">
          <VibeIcon size={16} />
          <span className="text-sm font-semibold text-text">Session Quick-Switcher</span>
          <button
            type="button"
            onClick={() => setGroupByProject((v) => !v)}
            className={`ml-auto text-[10px] px-2 py-0.5 rounded border transition-colors ${
              groupByProject
                ? 'bg-mauve/15 border-mauve/40 text-mauve'
                : 'bg-surface0 border-surface1 text-subtext0 hover:text-text'
            }`}
            title="Toggle grouping sessions by project directory"
          >
            {groupByProject ? '📁 By Project' : '☰ Flat List'}
          </button>
          <kbd className="text-[10px] text-subtext0 font-mono bg-surface0 border border-surface1 px-1.5 py-0.5 rounded">
            Ctrl+Alt+S
          </kbd>
        </div>

        {/* Search input */}
        <div className="px-3 py-2.5 border-b border-surface0 flex-shrink-0">
          <input
            ref={inputRef}
            value={query}
            onChange={e => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="Search sessions by name, content, or project path…"
            className="w-full bg-surface0 border border-surface1 rounded-lg px-3 py-2 text-sm text-text placeholder-subtext0 focus:outline-none focus:border-mauve/60 transition-colors"
          />
        </div>

        {/* Session list */}
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {filtered.length === 0 ? (
            <p className="text-center text-xs text-subtext0 py-10">
              {query ? 'No sessions match your search' : 'No sessions found'}
            </p>
          ) : groupByProject && !query ? (
            groupedProjects.map((group) => {
              const collapsed = Boolean(collapsedProjects[group.projectPath]);
              return (
                <div key={group.projectPath} className="space-y-0.5">
                  <div className="flex items-center gap-1.5 px-2 py-1 rounded bg-surface0/70">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedProjects((prev) => ({
                          ...prev,
                          [group.projectPath]: !prev[group.projectPath],
                        }))
                      }
                      className="flex items-center gap-1.5 flex-1 min-w-0 text-left text-[11px] font-semibold text-text hover:text-mauve"
                      title={group.projectPath}
                    >
                      <span className="text-[9px] text-subtext0">{collapsed ? '▸' : '▾'}</span>
                      <span>📁</span>
                      <span className="truncate">{group.label}</span>
                      {group.isActiveProject && (
                        <span className="text-[9px] px-1 rounded bg-green/15 text-green border border-green/30">
                          Active
                        </span>
                      )}
                      <span className="text-[10px] text-overlay0 font-normal truncate">
                        {group.projectPath !== '__unlinked__' ? group.projectPath : ''}
                      </span>
                    </button>
                    <span className="text-[10px] text-overlay0 tabular-nums">{group.items.length}</span>
                    {group.projectPath !== '__unlinked__' && (
                      <button
                        type="button"
                        onClick={() => {
                          newSession(group.projectPath).catch((err: unknown) => {
                            log.error('[SessionSwitcher] newSession failed:', err);
                          });
                          setOpen(false);
                        }}
                        className="text-[10px] px-1.5 py-0.5 rounded bg-blue/15 text-blue hover:bg-blue/25 flex-shrink-0"
                        title={`Start a new session linked to ${group.projectPath}`}
                      >
                        + New
                      </button>
                    )}
                  </div>
                  {!collapsed && (
                    <div className="pl-2 space-y-0.5">
                      {group.items.map((s) => {
                        const idx = flatOrdered.findIndex((f) => f.id === s.id);
                        return (
                          <SessionRow
                            key={s.id}
                            session={s}
                            isActive={s.id === activeSessionId}
                            isSelected={idx === clampedIdx}
                            onSelect={() => {
                              loadSession(s.id).catch((err: unknown) => {
                                log.error('[SessionSwitcher] loadSession failed:', err);
                              });
                              setOpen(false);
                            }}
                            onHover={() => setSelectedIdx(idx)}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          ) : (
            filtered.map((s, i) => (
              <SessionRow
                key={s.id}
                session={s}
                isActive={s.id === activeSessionId}
                isSelected={i === clampedIdx}
                showProjectBadge
                onSelect={() => {
                  loadSession(s.id).catch((err: unknown) => {
                    log.error('[SessionSwitcher] loadSession failed:', err);
                  });
                  setOpen(false);
                }}
                onHover={() => setSelectedIdx(i)}
              />
            ))
          )}
        </div>

        {/* Footer hints */}
        <div className="px-4 py-2 border-t border-surface0 flex items-center gap-4 flex-shrink-0">
          <span className="text-[10px] text-overlay0">↑↓ Navigate</span>
          <span className="text-[10px] text-overlay0">↵ Switch (syncs project folder)</span>
          <span className="text-[10px] text-overlay0">Esc Close</span>
          <button
            onClick={() => {
              if (confirm('Clear all sessions? This cannot be undone.')) {
                clearSessions().then(() => setOpen(false)).catch((err: unknown) => {
                  log.error('[SessionSwitcher] clearSessions failed:', err);
                });
              }
            }}
            className="text-[10px] text-red hover:text-red/80 transition-colors"
            title="Clear all sessions"
          >
            Clear All
          </button>
          <span className="ml-auto text-[10px] text-overlay0">
            {filtered.length} session{filtered.length !== 1 ? 's' : ''}
          </span>
        </div>
      </div>
    </div>
  );
};

export default SessionSwitcher;
