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

const Sidebar: React.FC<Props> = ({ currentPath, onFileSelect, onOpenFolder }) => {
  const [rootPath, setRootPath] = useState<string | null>(currentPath);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const orchestratorCwd = useOrchestratorStore((s) => s.cwd);

  useEffect(() => { if (currentPath) { setRootPath(currentPath); void loadDir(currentPath); } }, [currentPath]);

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

  const openFolder = async () => {
    try {
      const r = await window.electronAPI.openFileDialog({ properties: ['openDirectory'] });
      if (!r.canceled && r.filePaths.length > 0) {
        const folder = r.filePaths[0];
        setRootPath(folder);
        void loadDir(folder);
        // Propagate the opened folder as the project cwd (single source of truth) so the
        // orchestrator re-inits Memory + Graphify/ArchMentor + sessions for it. Without
        // this, opening via the Explorer left cwd empty → ArchMentor "No project loaded"
        // and memoryStore was never created for the project.
        onOpenFolder?.(folder);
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

  const isLinkedToChat = Boolean(rootPath && orchestratorCwd && rootPath === orchestratorCwd);

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface0">
        <span className="text-xs font-semibold text-subtext0 uppercase tracking-wider">Explorer</span>
        <div className="flex gap-1">
          <button onClick={openFile} className="text-subtext0 hover:text-text text-xs" title="Open File">📄</button>
          <button onClick={openFolder} className="text-subtext0 hover:text-text text-xs" title="Open Folder">📁</button>
          {rootPath && <button onClick={() => loadDir(rootPath)} className="text-subtext0 hover:text-text text-xs" title="Refresh">🔄</button>}
        </div>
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
