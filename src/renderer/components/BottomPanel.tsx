import React from 'react';
import type { BottomPanel } from '../App';

interface BottomPanelProps {
  isOpen: boolean;
  activeTab: BottomPanel;
  height: number;
  isDragging: boolean;
  tabs: { id: BottomPanel; label: string; icon: string }[];
  onTabSelect: (panel: BottomPanel) => void;
  onClose: () => void;
  onResizeStart: () => void;
  onLaunchTmuxTerminal?: () => void;
  children: React.ReactNode;
}

const BottomPanelComponent: React.FC<BottomPanelProps> = ({
  isOpen,
  activeTab,
  height,
  isDragging,
  tabs,
  onTabSelect,
  onClose,
  onResizeStart,
  onLaunchTmuxTerminal,
  children,
}) => (
  <>
    {!isOpen && (
      <div className="flex items-center gap-1 p-1 bg-mantle border-t border-surface0 flex-wrap">
        {tabs.map(t => (
          <button key={t.id} onClick={() => onTabSelect(t.id)} className="btn-secondary text-xs px-2 py-1 flex items-center gap-1">
            <span>{t.icon}</span><span>{t.label}</span>
          </button>
        ))}
        {onLaunchTmuxTerminal && (
          <button onClick={onLaunchTmuxTerminal} className="btn-secondary text-xs px-2 py-1 flex items-center gap-1 border border-green/50 text-green" title="Launch New TMUX Terminal">
            <span>🖥️</span><span>Terminal</span>
          </button>
        )}
      </div>
    )}
    {isOpen && <div className="resize-handle-h" onMouseDown={onResizeStart} />}
    <div
      className="flex-shrink-0 border-t border-surface0 flex flex-col overflow-hidden"
      style={{
        height: isOpen ? height : 0,
        overflow: 'hidden',
        transition: isDragging ? 'none' : 'height 200ms cubic-bezier(0.4, 0, 0.2, 1)',
      }}
    >
      <div className="flex items-center bg-mantle border-b border-surface0 overflow-x-auto flex-shrink-0">
        {tabs.map(t => (
          <button key={t.id} onClick={() => onTabSelect(t.id)} className={`tab-button ${activeTab === t.id ? 'tab-button-active' : 'tab-button-inactive'}`}>
            {t.icon} {t.label}
          </button>
        ))}
        {onLaunchTmuxTerminal && (
          <button onClick={onLaunchTmuxTerminal} className="tab-button border-l border-surface0 text-green hover:bg-surface0" title="Launch New TMUX Terminal">
            🖥️ Terminal
          </button>
        )}
        <div className="flex-1" />
        <button onClick={onClose} className="px-3 text-subtext0 hover:text-text text-lg">×</button>
      </div>
      <div className="flex-1 overflow-hidden">{children}</div>
    </div>
  </>
);

export default BottomPanelComponent;