import { create } from 'zustand';
import type { PanelId, TerminalSession } from '../types/editor';

interface LayoutState {
  activePanel: PanelId;
  showSidebar: boolean;
  showBottomSheet: boolean;
  bottomSheetPanel: 'terminal' | 'ai' | 'search';
  terminalSessions: TerminalSession[];
  activeTerminalId: string | null;

  setActivePanel: (panel: PanelId) => void;
  toggleSidebar: () => void;
  toggleBottomSheet: () => void;
  setBottomSheetPanel: (panel: LayoutState['bottomSheetPanel']) => void;
  addTerminalSession: (session: TerminalSession) => void;
  removeTerminalSession: (id: string) => void;
  setActiveTerminal: (id: string) => void;
}

export const useLayoutStore = create<LayoutState>()((set) => ({
  activePanel: 'editor',
  showSidebar: false,
  showBottomSheet: false,
  bottomSheetPanel: 'terminal',
  terminalSessions: [],
  activeTerminalId: null,

  setActivePanel: (panel) => set({ activePanel: panel }),
  toggleSidebar: () => set((s) => ({ showSidebar: !s.showSidebar })),
  toggleBottomSheet: () => set((s) => ({ showBottomSheet: !s.showBottomSheet })),
  setBottomSheetPanel: (panel) => set({ bottomSheetPanel: panel, showBottomSheet: true }),
  addTerminalSession: (session) => set((s) => ({
    terminalSessions: [...s.terminalSessions, session],
    activeTerminalId: session.id,
  })),
  removeTerminalSession: (id) => set((s) => ({
    terminalSessions: s.terminalSessions.filter(t => t.id !== id),
    activeTerminalId: s.activeTerminalId === id
      ? (s.terminalSessions.find(t => t.id !== id)?.id ?? null)
      : s.activeTerminalId,
  })),
  setActiveTerminal: (id) => set({ activeTerminalId: id }),
}));
