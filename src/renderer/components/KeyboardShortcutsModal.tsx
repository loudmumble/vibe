import React, { useEffect, useRef } from 'react';

interface KeyboardShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

interface ShortcutGroup {
  title: string;
  shortcuts: Array<{ keys: string; description: string }>;
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: 'General',
    shortcuts: [
      { keys: 'Ctrl+Shift+P', description: 'Command Palette' },
      { keys: 'Ctrl+P', description: 'Quick Open File' },
      { keys: 'Ctrl+B', description: 'Toggle Sidebar' },
      { keys: 'Ctrl+`', description: 'Toggle Terminal' },
      { keys: 'Ctrl+Shift+F', description: 'Find in Files' },
      { keys: 'Ctrl+Shift+G', description: 'Toggle AI Panel' },
      { keys: '?', description: 'Show Shortcuts Modal' },
    ],
  },
  {
    title: 'Editor',
    shortcuts: [
      { keys: 'Ctrl+N', description: 'New File' },
      { keys: 'Ctrl+O', description: 'Open File' },
      { keys: 'Ctrl+Alt+O', description: 'Open Project' },
      { keys: 'Ctrl+S', description: 'Save File' },
      { keys: 'Ctrl+Shift+S', description: 'Save As' },
      { keys: 'Ctrl+W', description: 'Close Tab' },
      { keys: 'Ctrl+Tab', description: 'Next Tab' },
      { keys: 'Ctrl+Shift+Tab', description: 'Previous Tab' },
      { keys: 'Ctrl+K', description: 'AI Inline Edit' },
      { keys: 'Alt+Shift+F', description: 'Format Document' },
      { keys: 'Ctrl+Z', description: 'Undo' },
      { keys: 'Ctrl+Shift+Z', description: 'Redo' },
      { keys: 'Ctrl+F', description: 'Find' },
      { keys: 'Ctrl+H', description: 'Find & Replace' },
      { keys: 'Ctrl+G', description: 'Go to Line' },
    ],
  },
  {
    title: 'Agent',
    shortcuts: [
      { keys: 'Enter', description: 'Send Message' },
      { keys: 'Shift+Enter', description: 'New Line' },
      { keys: 'Escape', description: 'Stop Agent' },
      { keys: 'Ctrl+L', description: 'Focus Agent Input' },
    ],
  },
  {
    title: 'Navigation',
    shortcuts: [
      { keys: 'Ctrl+Shift+D', description: 'Open Binary in Decompiler' },
      { keys: 'Ctrl+Shift+Space', description: 'Toggle Autocomplete' },
      { keys: 'Ctrl+Shift+O', description: 'Go to Symbol in Editor' },
    ],
  },
];

export const KeyboardShortcutsModal: React.FC<KeyboardShortcutsModalProps> = ({ open, onClose }) => {
  const modalRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open) {
        onClose();
      }
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [open, onClose]);

  useEffect(() => {
    if (open && modalRef.current) {
      modalRef.current.focus();
    }
  }, [open]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={onClose}>
      <div
        ref={modalRef}
        className="bg-surface0 rounded-lg shadow-xl max-w-2xl w-full mx-4 max-h-[80vh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        tabIndex={-1}
      >
        <div className="px-6 py-4 border-b border-surface1 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-text">Keyboard Shortcuts</h2>
          <button
            onClick={onClose}
            className="text-subtext0 hover:text-text transition-colors p-1"
            aria-label="Close"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="p-6 overflow-y-auto max-h-[calc(80vh-120px)]">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {SHORTCUT_GROUPS.map((group) => (
              <div key={group.title}>
                <h3 className="text-sm font-semibold text-mauve mb-3">{group.title}</h3>
                <div className="space-y-2">
                  {group.shortcuts.map((shortcut) => (
                    <div key={shortcut.keys} className="flex items-center justify-between">
                      <span className="text-xs text-subtext0">{shortcut.description}</span>
                      <kbd className="px-2 py-1 text-[10px] font-mono bg-surface1 rounded border border-surface2 text-text">
                        {shortcut.keys}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="px-6 py-4 border-t border-surface1 text-center">
          <p className="text-xs text-subtext0">Press <kbd className="px-1.5 py-0.5 bg-surface1 rounded border border-surface2">?</kbd> anytime to open this modal</p>
        </div>
      </div>
    </div>
  );
};

export default KeyboardShortcutsModal;
