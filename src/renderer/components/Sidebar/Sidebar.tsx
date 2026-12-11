import React, { useState, useEffect } from 'react';
import { useEditorStore } from '../../stores/editorStore';

interface DirEntry { name: string; isDirectory: boolean; path: string }

interface FileNodeProps {
  entry: DirEntry;
  depth: number;
  onFileSelect: (path: string) => void;
}

const FILE_ICONS: Record<string, string> = {
  js: '🟨', jsx: '⚛️', ts: '🔷', tsx: '⚛️', py: '🐍', rb: '💎', go: '🔵',
  rs: '🦀', c: '🔧', cpp: '🔧', h: '📝', java: '☕', html: '🌐', css: '🎨',
  json: '📋', md: '📝', yml: '⚙️', yaml: '⚙️', sh: '🖥️', elf: '⚡', exe: '💻',
  bin: '📦', lua: '🌙', sql: '🗄️', toml: '⚙️', lock: '🔒',
};

const filterAndSortEntries = (entries: DirEntry[]): DirEntry[] =>
  entries
    .filter(f => !f.name.startsWith('.') || f.name === '.env')
    .sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

const FileNode: React.FC<FileNodeProps> = ({ entry, depth, onFileSelect }) => {
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<DirEntry[]>([]);
  const { files } = useEditorStore();

  const isOpen = files.some(f => f.path === entry.path);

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
          ${isOpen ? 'text-blue' : 'text-text'}`}
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
        onClick={() => entry.isDirectory ? void expand() : onFileSelect(entry.path)}
      >
        <span className="mr-1.5 text-xs">{icon}</span>
        <span className="truncate">{entry.name}</span>
      </div>
      {expanded && children.map(c => (
        <FileNode key={c.path} entry={c} depth={depth + 1} onFileSelect={onFileSelect} />
      ))}
    </div>
  );
};

interface Props { currentPath: string | null; onFileSelect: (path: string) => void; onOpenFolder?: (path: string) => void }

import { useOrchestratorStore } from '../../stores/orchestratorStore';

function getParentDir(dirPath: string): string | null {
  const normalized = dirPath.replace(/[\\/]+$/, '');
  if (!normalized) return null;
  const lastSep = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (lastSep < 0) return null;
  if (lastSep === 0) return '/';
  const parent = normalized.slice(0, lastSep);
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`;
  return parent;
}

const Sidebar: React.FC<Props> = ({ currentPath, onFileSelect, onOpenFolder }) => {
  const [rootPath, setRootPath] = useState<string | null>(currentPath);
  const rootPathRef = React.useRef<string | null>(currentPath);
  const [history, setHistory] = useState<string[]>([]);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const orchestratorCwd = useOrchestratorStore((s) => s.cwd);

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
    setIsLoading(true);
    try {
      const r = await window.electronAPI.listDir(p);
      if (r.success && r.files) {
        setEntries(filterAndSortEntries(r.files));
      } else {
        setEntries([]);
      }
    } catch (err) {
      console.error('[Sidebar] Failed to list directory:', p, err);
      setEntries([]);
    } finally {
      setIsLoading(false);
    }
  };

  const navigateTo = (targetDir: string, recordHistory = true) => {
    const prev = rootPathRef.current;
    if (recordHistory && prev && prev !== targetDir) {
      setHistory((h) => (h[h.length - 1] === prev ? h : [...h.slice(-24), prev]));
    }
    rootPathRef.current = targetDir;
    setRootPath(targetDir);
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
        // Propagate the opened folder as the project cwd (single source of truth) so the
        // orchestrator re-inits Memory + Graphify/ArchMentor + sessions for it. Without
        // this, opening via the Explorer left cwd empty → ArchMentor "No project loaded"
        // and memoryStore was never created for the project.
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

  const openFile = async () => {
    try {
      const r = await window.electronAPI.openFileDialog({ properties: ['openFile'], filters: [{ name: 'All Files', extensions: ['*'] }] });
      if (!r.canceled && r.filePaths.length > 0) onFileSelect(r.filePaths[0]);
    } catch (err) {
      console.error('[Sidebar] Failed to open file dialog:', err);
    }
  };

  const activeLinkedPath = orchestratorCwd || rootPath;
  const isLinkedToChat = Boolean(rootPath && orchestratorCwd && rootPath === orchestratorCwd);

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-surface0/60">
        <span className="text-[10px] font-semibold text-subtext0 uppercase tracking-wider">Explorer</span>
        {rootPath && (
          <button
            type="button"
            onClick={() => void loadDir(rootPath)}
            className="text-subtext0 hover:text-text text-xs leading-none"
            title="Refresh"
            aria-label="Refresh"
          >
            🔄
          </button>
        )}
      </div>

      {/* Explorer toolbar: $folder-button | <- | ^ | New File | Open File | Open Directory */}
      <div className="flex items-center gap-1 px-2 py-1.5 border-b border-surface0 min-w-0">
        <button
          type="button"
          onClick={() => void openFolder()}
          className={`text-[10px] px-1.5 py-0.5 rounded border flex items-center gap-1 min-w-0 flex-1 truncate transition-colors ${
            activeLinkedPath
              ? 'bg-green/10 border-green/30 text-green hover:bg-green/20'
              : 'bg-surface0 border-surface1 text-subtext0 hover:text-text'
          }`}
          title={
            activeLinkedPath
              ? `Linked project: ${activeLinkedPath} (click to switch directory)`
              : 'No project folder linked (click to link a directory)'
          }
        >
          <span className="flex-shrink-0">📁</span>
          <span className="truncate">
            {activeLinkedPath
              ? (activeLinkedPath.split(/[\\/]/).filter(Boolean).pop() || activeLinkedPath)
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
          onClick={() => void openFile()}
          className="p-0.5 rounded text-subtext0 hover:text-text hover:bg-surface0 transition-colors flex-shrink-0"
          title="Open File (Ctrl+O)"
          aria-label="Open File"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <path d="M14 2v6h6" />
            <path d="M8 13h8" />
            <path d="M8 17h5" />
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
      </div>

      <div className="flex-1 overflow-y-auto py-1">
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
        {!isLoading && rootPath && entries.length === 0 && (
          <div className="p-3 text-center text-subtext0 text-xs">Empty folder</div>
        )}
        {entries.map(e => (
          <FileNode key={e.path} entry={e} depth={0} onFileSelect={onFileSelect} />
        ))}
      </div>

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
