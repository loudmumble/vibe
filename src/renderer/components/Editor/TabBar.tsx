import React, { useState, useRef, useEffect } from 'react';
import { useEditorStore } from '../../stores/editorStore';

interface ContextMenu {
  x: number;
  y: number;
  fileId: string;
}

const TabBar: React.FC = () => {
  const { files, activeFileId, setActiveFile, removeFile, addFile, virtualTabs, closeVirtualTab, splitToRight, splitFileId,
          togglePinned, closeOtherFiles, closeFilesToRight, reorderFiles } = useEditorStore();
  const [contextMenu, setContextMenu] = useState<ContextMenu | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Close context menu on click outside
  useEffect(() => {
    if (!contextMenu) return;
    const handler = () => setContextMenu(null);
    window.addEventListener('click', handler);
    return () => window.removeEventListener('click', handler);
  }, [contextMenu]);

  if (files.length === 0 && virtualTabs.length === 0) return null;

  const newFile = () => {
    addFile({ name: 'Untitled', path: '', content: '', language: 'typescript', isModified: false });
  };

  // Bulk-close operations respect pinned tabs (pinned are kept).
  const closeOthers = (keepId: string) => closeOtherFiles(keepId);
  const closeToRight = (fromId: string) => closeFilesToRight(fromId);
  const closeAll = () => {
    files.filter(f => !f.pinned).forEach(f => removeFile(f.id));
  };

  return (
    <div className="flex bg-mantle border-b border-surface0 overflow-x-auto flex-shrink-0">
      {/* Virtual tabs (Tutor, etc.) — rendered first, pinned left */}
      {virtualTabs.map(vt => (
        <div key={vt.id}
          className={`group flex items-center gap-1.5 px-3 py-2 cursor-pointer border-r border-surface0 min-w-0 flex-shrink-0
            ${activeFileId === vt.id ? 'bg-base text-mauve border-b-2 border-b-mauve' : 'bg-mantle text-subtext0 hover:bg-surface0 hover:text-mauve'}`}
          onClick={() => setActiveFile(vt.id)}
        >
          <span className="text-xs">{vt.icon}</span>
          <span className="text-xs font-medium">{vt.name}</span>
          <button
            className="text-subtext0 hover:text-red text-xs ml-1 flex-shrink-0 w-4 h-4 flex items-center justify-center rounded hover:bg-surface1 opacity-0 group-hover:opacity-100 transition-opacity"
            onClick={(e) => { e.stopPropagation(); closeVirtualTab(vt.kind); }}>
            ×
          </button>
        </div>
      ))}
      {/* File tabs */}
      {files.map(f => (
        <div key={f.id}
          draggable
          onDragStart={() => setDragId(f.id)}
          onDragOver={(e) => e.preventDefault()}
          onDrop={() => { if (dragId && dragId !== f.id) reorderFiles(dragId, f.id); setDragId(null); }}
          onDragEnd={() => setDragId(null)}
          className={`group flex items-center gap-1.5 px-3 py-2 cursor-pointer border-r border-surface0 min-w-0 flex-shrink-0 max-w-48
            ${activeFileId === f.id ? 'bg-base text-text border-b-2 border-b-mauve' : 'bg-mantle text-subtext0 hover:bg-surface0 hover:text-text'}
            ${splitFileId === f.id ? 'border-b-2 border-b-blue' : ''}
            ${dragId === f.id ? 'opacity-50' : ''}`}
          onClick={() => setActiveFile(f.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setContextMenu({ x: e.clientX, y: e.clientY, fileId: f.id });
          }}
        >
          {f.pinned && <span className="text-mauve text-[10px] flex-shrink-0" title="Pinned">📌</span>}
          <span className="text-xs truncate">
            {f.isModified && <span className="text-yellow mr-1">●</span>}
            {f.name}
          </span>
          <button
            className="text-subtext0 hover:text-red text-xs ml-1 flex-shrink-0 w-4 h-4 flex items-center justify-center rounded hover:bg-surface1 opacity-0 group-hover:opacity-100 transition-opacity"
            onClick={(e) => { e.stopPropagation(); removeFile(f.id); }}>
            ×
          </button>
        </div>
      ))}
      {/* New tab button */}
      <button
        onClick={newFile}
        className="flex items-center justify-center px-2 py-2 text-subtext0 hover:text-text hover:bg-surface0 transition-colors flex-shrink-0"
        title="New File (Ctrl+N)"
      >
        <span className="text-sm">+</span>
      </button>

      {/* Context menu */}
      {contextMenu && (
        <div
          ref={menuRef}
          className="fixed z-50 bg-surface0 border border-surface1 rounded-lg shadow-lg py-1 min-w-[160px]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={() => setContextMenu(null)}
        >
          <button className="w-full text-left px-3 py-1.5 text-xs text-text hover:bg-surface1 transition-colors"
            onClick={() => removeFile(contextMenu.fileId)}>
            Close
          </button>
          <button className="w-full text-left px-3 py-1.5 text-xs text-text hover:bg-surface1 transition-colors"
            onClick={() => closeOthers(contextMenu.fileId)}>
            Close Others
          </button>
          <button className="w-full text-left px-3 py-1.5 text-xs text-text hover:bg-surface1 transition-colors"
            onClick={() => closeToRight(contextMenu.fileId)}>
            Close to the Right
          </button>
          <div className="border-t border-surface1 my-1" />
          <button className="w-full text-left px-3 py-1.5 text-xs text-text hover:bg-surface1 transition-colors"
            onClick={() => togglePinned(contextMenu.fileId)}>
            {files.find(f => f.id === contextMenu.fileId)?.pinned ? 'Unpin Tab' : 'Pin Tab'}
          </button>
          <div className="border-t border-surface1 my-1" />
          <button className="w-full text-left px-3 py-1.5 text-xs text-blue hover:bg-surface1 transition-colors"
            onClick={() => {
              if (splitFileId === contextMenu.fileId) {
                useEditorStore.getState().closeSplit();
              } else {
                splitToRight(contextMenu.fileId);
              }
            }}>
            {splitFileId === contextMenu.fileId ? 'Close Split' : 'Split Right'}
          </button>
          <div className="border-t border-surface1 my-1" />
          <button className="w-full text-left px-3 py-1.5 text-xs text-red hover:bg-surface1 transition-colors"
            onClick={closeAll}>
            Close All
          </button>
          {contextMenu.fileId && files.find(f => f.id === contextMenu.fileId)?.path && (
            <>
              <div className="border-t border-surface1 my-1" />
              <button className="w-full text-left px-3 py-1.5 text-xs text-text hover:bg-surface1 transition-colors"
                onClick={() => {
                  const file = files.find(f => f.id === contextMenu.fileId);
                  if (file?.path) navigator.clipboard.writeText(file.path);
                }}>
                Copy Path
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default TabBar;
