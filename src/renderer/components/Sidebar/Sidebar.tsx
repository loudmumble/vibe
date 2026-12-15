import React, { useState, useEffect } from 'react';
import { useEditorStore } from '../../stores/editorStore';

interface DirEntry { name: string; isDirectory: boolean; path: string }

interface FileNodeProps {
  entry: DirEntry;
  depth: number;
  selectedPath: string | null;
  onFileSelect: (path: string) => void;
  onContextMenu: (e: React.MouseEvent, entry: DirEntry) => void;
}

const FILE_ICONS: Record<string, string> = {
  js: '🟨', jsx: '⚛️', ts: '🔷', tsx: '⚛️', py: '🐍', rb: '💎', go: '🔵',
  rs: '🦀', c: '🔧', cpp: '🔧', h: '📝', java: '☕', html: '🌐', css: '🎨',
  json: '📋', md: '📝', yml: '⚙️', yaml: '⚙️', sh: '🖥️', elf: '⚡', exe: '💻',
  bin: '📦', lua: '🌙', sql: '🗄️', toml: '⚙️', lock: '🔒',
  png: '🖼️', jpg: '🖼️', jpeg: '🖼️', webp: '🖼️', gif: '🖼️', bmp: '🖼️', svg: '🎨',
  mp4: '🎬', webm: '🎬', mov: '🎬', mkv: '🎬',
};

const filterAndSortEntries = (entries: DirEntry[]): DirEntry[] =>
  entries
    .filter(f => !f.name.startsWith('.') || f.name === '.env')
    .sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

const FileNode: React.FC<FileNodeProps> = React.memo(({ entry, depth, selectedPath, onFileSelect, onContextMenu }) => {
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<DirEntry[]>([]);
  const isOpen = useEditorStore((s) => s.files.some((f) => f.path === entry.path));
  const isSelected = selectedPath === entry.path;

  const expand = async () => {
    if (!expanded) {
      try {
        const r = await window.electronAPI.listDir(entry.path);
        if (r.success && r.files) {
          setChildren(filterAndSortEntries(r.files));
        }
      } catch (err) {
        console.error('[Sidebar] Failed to expand directory:', entry.path, err);
        return;
      }
    }
    setExpanded(e => !e);
  };

  const icon = entry.isDirectory
    ? (expanded ? '📂' : '📁')
    : (FILE_ICONS[entry.name.split('.').pop()?.toLowerCase() ?? ''] || '📄');

  return (
    <div>
      <div
        className={`flex items-center py-0.5 cursor-pointer hover:bg-surface0 rounded transition-colors text-sm
          ${isOpen ? 'text-blue' : 'text-text'} ${isSelected ? 'bg-surface0/80' : ''}`}
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
        onClick={() => entry.isDirectory ? void expand() : onFileSelect(entry.path)}
        onContextMenu={(e) => onContextMenu(e, entry)}
      >
        <span className="mr-1.5 text-xs">{icon}</span>
        <span className="truncate">{entry.name}</span>
      </div>
      {expanded && children.map(c => (
        <FileNode
          key={c.path}
          entry={c}
          depth={depth + 1}
          selectedPath={selectedPath}
          onFileSelect={onFileSelect}
          onContextMenu={onContextMenu}
        />
      ))}
    </div>
  );
});

interface Props { currentPath: string | null; onFileSelect: (path: string) => void; onOpenFolder?: (path: string) => void }

import { useOrchestratorStore } from '../../stores/orchestratorStore';

function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p);
}

function getParentDir(dirPath: string): string | null {
  if (isWindowsPath(dirPath)) {
    const normalized = dirPath.replace(/[\\/]+$/, '');
    if (!normalized || /^[A-Za-z]:$/.test(normalized)) return null;
    const lastSep = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
    if (lastSep < 0) return null;
    const parent = normalized.slice(0, lastSep);
    if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`;
    return parent || null;
  }
  const normalized = dirPath.replace(/\/+$/, '');
  if (!normalized) return null;
  const lastSep = normalized.lastIndexOf('/');
  if (lastSep < 0) return null;
  if (lastSep === 0) return '/';
  return normalized.slice(0, lastSep);
}

const Sidebar: React.FC<Props> = ({ currentPath, onFileSelect, onOpenFolder }) => {
  const [rootPath, setRootPath] = useState<string | null>(currentPath);
  const rootPathRef = React.useRef<string | null>(currentPath);
  const loadSeqRef = React.useRef(0);
  const [history, setHistory] = useState<string[]>([]);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [selectedIdx, setSelectedIdx] = useState<number>(-1);
  const [isDragOver, setIsDragOver] = useState(false);
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; entry: DirEntry } | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ entry: DirEntry; value: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DirEntry | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const orchestratorCwd = useOrchestratorStore((s) => s.cwd);
  const recentPaths = useEditorStore((s) => s.recentPaths);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [contextMenu]);

  useEffect(() => {
    if (currentPath) {
      const prev = rootPathRef.current;
      if (prev && prev !== currentPath) {
        setHistory((h) => (h[h.length - 1] === prev ? h : [...h.slice(-24), prev]));
      }
      rootPathRef.current = currentPath;
      setRootPath(currentPath);
      void loadDir(currentPath);
    }
  }, [currentPath]);

  const loadDir = async (p: string) => {
    const seq = ++loadSeqRef.current;
    setIsLoading(true);
    try {
      const r = await window.electronAPI.listDir(p);
      if (seq !== loadSeqRef.current) return;
      if (r.success && r.files) {
        setEntries(filterAndSortEntries(r.files));
      } else {
        setEntries([]);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      console.error('[Sidebar] Failed to list directory:', p, err);
      setEntries([]);
    } finally {
      if (seq === loadSeqRef.current) {
        setIsLoading(false);
      }
    }
  };

  const navigateTo = (targetDir: string, recordHistory = true) => {
    const prev = rootPathRef.current;
    if (recordHistory && prev && prev !== targetDir) {
      setHistory((h) => (h[h.length - 1] === prev ? h : [...h.slice(-24), prev]));
    }
    rootPathRef.current = targetDir;
    setRootPath(targetDir);
    setSelectedIdx(-1);
    void loadDir(targetDir);
  };

  const goBack = () => {
    if (history.length === 0) return;
    const prev = history[history.length - 1];
    setHistory((h) => h.slice(0, -1));
    navigateTo(prev, false);
  };

  const parentDir = rootPath ? getParentDir(rootPath) : null;
  const goUp = () => {
    if (!parentDir) return;
    navigateTo(parentDir, true);
  };

  const newFile = () => {
    useEditorStore.getState().addFile({
      name: 'Untitled',
      path: '',
      content: '',
      language: 'plaintext',
      isModified: false,
    });
  };

  const openFolder = async () => {
    try {
      const r = await window.electronAPI.openFileDialog({ properties: ['openDirectory'] });
      if (!r.canceled && r.filePaths.length > 0) {
        const folder = r.filePaths[0];
        navigateTo(folder, true);
        if (onOpenFolder) {
          onOpenFolder(folder);
        } else {
          await useOrchestratorStore.getState().setCwd(folder);
        }
      }
    } catch (err) {
      console.error('[Sidebar] Failed to open folder dialog:', err);
    }
  };

  const visibleEntries = filterText.trim()
    ? entries.filter((e) => e.name.toLowerCase().includes(filterText.trim().toLowerCase()))
    : entries;

  const selectedPath = selectedIdx >= 0 && selectedIdx < visibleEntries.length
    ? visibleEntries[selectedIdx].path
    : null;

  const handleTreeKeyDown = (e: React.KeyboardEvent) => {
    if (visibleEntries.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(visibleEntries.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && selectedIdx >= 0 && selectedIdx < visibleEntries.length) {
      e.preventDefault();
      const target = visibleEntries[selectedIdx];
      if (target.isDirectory) navigateTo(target.path, true);
      else onFileSelect(target.path);
    } else if (e.key === 'Escape') {
      setFilterText('');
      setSelectedIdx(-1);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const dropped = Array.from(e.dataTransfer.files || []);
    for (const f of dropped) {
      const filePath = (f as File & { path?: string }).path;
      if (filePath) onFileSelect(filePath);
    }
  };

  const handleEntryContextMenu = (e: React.MouseEvent, entry: DirEntry) => {
    e.preventDefault();
    setActionError(null);
    setContextMenu({ x: e.clientX, y: e.clientY, entry });
  };

  const handleRenameSubmit = async () => {
    if (!renameTarget) return;
    const trimmed = renameTarget.value.trim();
    if (!trimmed || trimmed === renameTarget.entry.name || trimmed.includes('/') || trimmed.includes('\\')) {
      setRenameTarget(null);
      return;
    }
    const parent = getParentDir(renameTarget.entry.path);
    if (!parent) {
      setRenameTarget(null);
      return;
    }
    const sep = isWindowsPath(renameTarget.entry.path) ? '\\' : '/';
    const newPath = parent.endsWith(sep) ? `${parent}${trimmed}` : `${parent}${sep}${trimmed}`;
    try {
      const res = await window.electronAPI.renameFile?.(renameTarget.entry.path, newPath);
      if (res && !res.success) {
        setActionError(res.error || 'Rename failed');
      } else if (rootPath) {
        await loadDir(rootPath);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenameTarget(null);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;
    try {
      const res = await window.electronAPI.deleteFile?.(deleteTarget.path);
      if (res && !res.success) {
        setActionError(res.error || 'Delete failed');
      } else if (rootPath) {
        await loadDir(rootPath);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleteTarget(null);
    }
  };

  const linkedCwd = orchestratorCwd;
  const isLinkedToChat = Boolean(rootPath && orchestratorCwd && rootPath === orchestratorCwd);

  return (
    <div
      className={`h-full flex flex-col bg-mantle relative ${isDragOver ? 'ring-1 ring-inset ring-blue' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
      onDragLeave={() => setIsDragOver(false)}
      onDrop={handleDrop}
    >
      {/* Single-row Explorer header: linked-folder button | <- | ^ | New File | Open Directory (+ Refresh) */}
      <div
        data-testid="explorer-toolbar"
        className="flex items-center gap-1 px-2 py-1.5 border-b border-surface0 min-w-0"
      >
        <button
          type="button"
          onClick={() => void openFolder()}
          className={`text-[10px] px-1.5 py-0.5 rounded border flex items-center gap-1 min-w-0 flex-1 truncate transition-colors ${
            linkedCwd
              ? 'bg-green/10 border-green/30 text-green hover:bg-green/20'
              : 'bg-surface0 border-surface1 text-subtext0 hover:text-text'
          }`}
          title={
            linkedCwd
              ? `Linked project: ${linkedCwd} (click to switch directory)`
              : 'No project folder linked (click to link a directory)'
          }
        >
          <span className="flex-shrink-0">📁</span>
          <span className="truncate">
            {linkedCwd
              ? (linkedCwd.split(/[\\/]/).filter(Boolean).pop() || linkedCwd)
              : 'Link Project'}
          </span>
        </button>

        <span className="w-px h-3.5 bg-surface1 flex-shrink-0" aria-hidden="true" />

        <button
          type="button"
          onClick={goBack}
          disabled={history.length === 0}
          className="p-0.5 rounded text-subtext0 hover:text-text hover:bg-surface0 disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-subtext0 transition-colors flex-shrink-0"
          title="Back to previous directory"
          aria-label="Back"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5" />
            <path d="m12 19-7-7 7-7" />
          </svg>
        </button>

        <span className="w-px h-3.5 bg-surface1 flex-shrink-0" aria-hidden="true" />

        <button
          type="button"
          onClick={goUp}
          disabled={!parentDir}
          className="p-0.5 rounded text-subtext0 hover:text-text hover:bg-surface0 disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-subtext0 transition-colors flex-shrink-0"
          title={parentDir ? `Parent directory (${parentDir})` : 'Parent directory'}
          aria-label="Parent Directory"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m18 15-6-6-6 6" />
          </svg>
        </button>

        <span className="w-px h-3.5 bg-surface1 flex-shrink-0" aria-hidden="true" />

        <button
          type="button"
          onClick={newFile}
          className="p-0.5 rounded text-subtext0 hover:text-text hover:bg-surface0 transition-colors flex-shrink-0"
          title="New File (Ctrl+N)"
          aria-label="New File"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <path d="M14 2v6h6" />
            <path d="M12 18v-6" />
            <path d="M9 15h6" />
          </svg>
        </button>

        <span className="w-px h-3.5 bg-surface1 flex-shrink-0" aria-hidden="true" />

        <button
          type="button"
          onClick={() => void openFolder()}
          className="p-0.5 rounded text-subtext0 hover:text-text hover:bg-surface0 transition-colors flex-shrink-0"
          title="Open Directory"
          aria-label="Open Directory"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
        </button>

        {rootPath && (
          <>
            <span className="w-px h-3.5 bg-surface1 flex-shrink-0" aria-hidden="true" />
            <button
              type="button"
              onClick={() => void loadDir(rootPath)}
              className="p-0.5 rounded text-subtext0 hover:text-text hover:bg-surface0 transition-colors flex-shrink-0"
              title="Refresh"
              aria-label="Refresh"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
          </>
        )}
      </div>

      <div
        className="flex-1 overflow-y-auto py-1 outline-none"
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
      >
        {rootPath && entries.length > 0 && (
          <div className="px-2 pb-1">
            <input
              type="text"
              value={filterText}
              onChange={(e) => { setFilterText(e.target.value); setSelectedIdx(0); }}
              placeholder="Filter files…"
              aria-label="Filter files"
              className="w-full px-2 py-0.5 text-[11px] bg-crust border border-surface1 rounded text-text placeholder-subtext0 outline-none focus:border-blue"
            />
          </div>
        )}

        {actionError && (
          <div className="mx-2 mb-1 px-2 py-1 text-[10px] rounded bg-red/15 text-red flex items-center justify-between">
            <span className="truncate">{actionError}</span>
            <button type="button" onClick={() => setActionError(null)} className="ml-1">×</button>
          </div>
        )}

        {renameTarget && (
          <div className="mx-2 mb-1 p-1.5 rounded bg-surface0 border border-surface1 flex items-center gap-1">
            <input
              type="text"
              autoFocus
              value={renameTarget.value}
              onChange={(e) => setRenameTarget({ ...renameTarget, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRenameSubmit();
                if (e.key === 'Escape') setRenameTarget(null);
              }}
              className="flex-1 min-w-0 px-1.5 py-0.5 text-[11px] bg-crust border border-surface1 rounded text-text outline-none"
            />
            <button type="button" onClick={() => void handleRenameSubmit()} className="text-[10px] px-1.5 py-0.5 rounded bg-blue/20 text-blue">Save</button>
            <button type="button" onClick={() => setRenameTarget(null)} className="text-[10px] px-1 text-subtext0">×</button>
          </div>
        )}

        {deleteTarget && (
          <div className="mx-2 mb-1 p-1.5 rounded bg-red/10 border border-red/30 text-[10px] space-y-1">
            <div className="text-red truncate">Delete {deleteTarget.name}?</div>
            <div className="flex items-center gap-1.5">
              <button type="button" onClick={() => void handleDeleteConfirm()} className="px-1.5 py-0.5 rounded bg-red/20 text-red hover:bg-red/30">Confirm</button>
              <button type="button" onClick={() => setDeleteTarget(null)} className="px-1.5 py-0.5 rounded bg-surface0 text-subtext0">Cancel</button>
            </div>
          </div>
        )}

        {isLoading && (
          <div className="p-3 text-center text-subtext0 text-xs">Loading...</div>
        )}
        {!isLoading && !rootPath && (
          <div className="p-4 text-center text-subtext0">
            <div className="text-3xl mb-2">📁</div>
            <p className="text-xs">No folder open</p>
            <button onClick={openFolder} className="mt-2 btn-secondary text-xs px-2 py-1">Open Folder</button>
          </div>
        )}
        {!isLoading && rootPath && visibleEntries.length === 0 && (
          <div className="p-3 text-center text-subtext0 text-xs">
            {filterText.trim() ? 'No matching files' : 'Empty folder'}
          </div>
        )}
        {visibleEntries.map(e => (
          <FileNode
            key={e.path}
            entry={e}
            depth={0}
            selectedPath={selectedPath}
            onFileSelect={onFileSelect}
            onContextMenu={handleEntryContextMenu}
          />
        ))}

        {recentPaths.length > 0 && (
          <div className="mt-2 pt-1.5 border-t border-surface0 px-2">
            <button
              type="button"
              onClick={() => setRecentExpanded((v) => !v)}
              className="w-full flex items-center justify-between text-[10px] uppercase tracking-wider text-subtext0 hover:text-text py-0.5"
            >
              <span>Recent Files ({recentPaths.length})</span>
              <span>{recentExpanded ? '▾' : '▸'}</span>
            </button>
            {recentExpanded && (
              <div className="mt-1 space-y-0.5">
                {recentPaths.slice(0, 8).map((rp) => {
                  const base = rp.split(/[\\/]/).filter(Boolean).pop() || rp;
                  return (
                    <button
                      key={rp}
                      type="button"
                      onClick={() => onFileSelect(rp)}
                      title={rp}
                      className="w-full text-left truncate text-xs px-1.5 py-0.5 rounded text-subtext0 hover:text-text hover:bg-surface0"
                    >
                      📄 {base}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {contextMenu && (
        <div
          className="fixed z-50 bg-crust border border-surface1 rounded-lg shadow-xl py-1 min-w-[150px] text-xs"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="w-full text-left px-3 py-1.5 hover:bg-surface0 text-text"
            onClick={() => {
              navigator.clipboard?.writeText(contextMenu.entry.path).catch(() => {});
              setContextMenu(null);
            }}
          >
            Copy Path
          </button>
          <button
            type="button"
            className="w-full text-left px-3 py-1.5 hover:bg-surface0 text-text"
            onClick={() => {
              const dir = contextMenu.entry.isDirectory
                ? contextMenu.entry.path
                : (getParentDir(contextMenu.entry.path) ?? contextMenu.entry.path);
              window.dispatchEvent(new CustomEvent('vibe:run-in-terminal', {
                detail: { command: `cd ${JSON.stringify(dir)}` },
              }));
              setContextMenu(null);
            }}
          >
            Open in Terminal
          </button>
          <button
            type="button"
            className="w-full text-left px-3 py-1.5 hover:bg-surface0 text-text"
            onClick={() => {
              setRenameTarget({ entry: contextMenu.entry, value: contextMenu.entry.name });
              setContextMenu(null);
            }}
          >
            Rename
          </button>
          <button
            type="button"
            className="w-full text-left px-3 py-1.5 hover:bg-red/15 text-red"
            onClick={() => {
              setDeleteTarget(contextMenu.entry);
              setContextMenu(null);
            }}
          >
            Delete
          </button>
        </div>
      )}

      {rootPath && (
        <div className="px-3 py-1.5 border-t border-surface0 text-xs text-subtext0 flex items-center justify-between gap-2" title={rootPath}>
          <span className="truncate">{rootPath.split('/').pop()}</span>
          {isLinkedToChat ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-green flex-shrink-0" title={`Connected to active chat session (${rootPath})`}>
              <span className="w-1.5 h-1.5 rounded-full bg-green" />
              Linked
            </span>
          ) : (
            <button
              type="button"
              onClick={() => onOpenFolder?.(rootPath)}
              className="text-[10px] text-blue hover:underline flex-shrink-0"
              title="Link this folder to the active chat session"
            >
              Link to chat
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default Sidebar;
