import { useEffect, useRef } from 'react';
import { useEditorStore } from '../stores/editorStore';

export interface KeybindingCallbacks {
  newWindow: () => void;
}

/**
 * Central keybinding manager for Vibe IDE.
 *
 * Only handles shortcuts with NO Electron menu accelerator.
 * Shortcuts with accelerators (Ctrl+W, Ctrl+B, Ctrl+`, Ctrl+G,
 * Ctrl+Shift+F, Ctrl+O, Ctrl+S, etc.) are handled via IPC from
 * the Electron menu — adding them here causes double-fire.
 */
export function useKeybindings(callbacks: KeybindingCallbacks): void {
  const cbRef = useRef(callbacks);
  cbRef.current = callbacks;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const ctrl = e.ctrlKey || e.metaKey;
      const cb = cbRef.current;

      // --- Ctrl+Tab / Ctrl+Shift+Tab — Cycle tabs ---
      if (ctrl && e.key === 'Tab') {
        e.preventDefault();
        const { files, activeFileId, setActiveFile } = useEditorStore.getState();
        if (files.length <= 1) return;
        const idx = files.findIndex(f => f.id === activeFileId);
        if (idx === -1) return;
        const next = e.shiftKey
          ? (idx - 1 + files.length) % files.length
          : (idx + 1) % files.length;
        setActiveFile(files[next].id);
        return;
      }

      // Ctrl+W, Ctrl+B, Ctrl+`, Ctrl+G, Ctrl+Shift+F are handled by
      // Electron menu accelerators via IPC. Do NOT duplicate them here.

      // --- Ctrl+Shift+N — New window ---
      if (ctrl && e.shiftKey && e.key === 'N') {
        e.preventDefault();
        cb.newWindow();
        return;
      }

      // Ctrl+N, Ctrl+O, Ctrl+S, Ctrl+Shift+S are handled by Electron menu
      // accelerators → IPC events. No DOM handler needed to avoid double-fire.
    };

    document.addEventListener('keydown', handler, true); // capture phase
    return () => document.removeEventListener('keydown', handler, true);
  }, []); // register once — cbRef keeps callbacks fresh
}
