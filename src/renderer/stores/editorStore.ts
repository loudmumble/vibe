import { logger } from '../utils/logger';
const log = logger.child('EditorStore');
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createDebouncedLocalStorage } from './debouncedStorage';

const { storage: editorPersistStorage } = createDebouncedLocalStorage(0);
import {
  DEFAULT_ACCENT_COLOR,
  sanitizeAccentColor,
  sanitizeThemeId,
  type VibeThemeId,
} from '../utils/theme';
import { isMediaFilePath } from '../utils/mediaFiles';

export interface FileTab {
  id: string;
  name: string;
  path: string;
  content: string;
  language: string;
  isModified: boolean;
  /** Pinned tabs sort first and are skipped by "close others"/"close all". Session-only. */
  pinned?: boolean;
  /** Binary file metadata - if set, this file should show BinaryAnalysisPanel */
  binaryInfo?: {
    fileSize: number;
    hexDump: string;
  };
}

export type AutoSaveMode = 'off' | 'afterDelay' | 'onFocusChange';

/** A user-defined code snippet fed into the editor's completion provider. */
export interface UserSnippet {
  id: string;
  label: string;
  prefix: string;
  body: string;
  language?: string;
}

/** Virtual (non-file) tab type — rendered as a component instead of Monaco */
export type VirtualTabKind = 'tutor' | 'comfyui';

export interface VirtualTab {
  id: string;
  kind: VirtualTabKind;
  name: string;
  icon: string;
}

export interface EditorState {
  files: FileTab[];
  activeFileId: string | null;
  fontSize: number;
  tabSize: number;
  wordWrap: boolean;
  minimap: boolean;
  lineNumbers: boolean;
  autocompleteEnabled: boolean;
  recentPaths: string[];
  selection: { start: number; end: number } | null;

  // Phase 1 editor UX settings (all persisted)
  autoSaveMode: AutoSaveMode;
  autoSaveDelayMs: number;
  stickyScroll: boolean;
  indentGuides: boolean;
  renderWhitespace: 'none' | 'boundary' | 'all';
  formatOnSave: boolean;
  /** Opt-in: spawn real language servers (LSP) for completion/hover/definition/rename/diagnostics. */
  lspServersEnabled: boolean;
  /** Paths of files that were open last session — used to restore tabs on launch. */
  openPaths: string[];
  /** Whether restoreSession() has finished — prevents startup edits from wiping persisted openPaths. */
  sessionRestored: boolean;
  /** User-defined snippets fed into the completion provider. */
  userSnippets: UserSnippet[];

  setAutoSaveMode: (mode: AutoSaveMode) => void;
  setAutoSaveDelayMs: (ms: number) => void;
  setStickyScroll: (enabled: boolean) => void;
  setIndentGuides: (enabled: boolean) => void;
  setRenderWhitespace: (mode: 'none' | 'boundary' | 'all') => void;
  setFormatOnSave: (enabled: boolean) => void;
  setLspServersEnabled: (enabled: boolean) => void;
  /** Reopen the files that were open last session (re-reads disk so content is never stale). */
  restoreSession: () => Promise<void>;
  togglePinned: (id: string) => void;
  closeOtherFiles: (id: string) => void;
  closeFilesToRight: (id: string) => void;
  reorderFiles: (fromId: string, toId: string) => void;
  addSnippet: (snippet: Omit<UserSnippet, 'id'>) => void;
  updateSnippet: (id: string, updates: Partial<Omit<UserSnippet, 'id'>>) => void;
  removeSnippet: (id: string) => void;

  /** Virtual tabs (tutor, etc.) rendered as components in the editor area */
  virtualTabs: VirtualTab[];

  /** Split view: if set, the editor area has two panes (left active + right split) */
  splitFileId: string | null;

  // Feature flags
  aiActionsEnabled: boolean;
  lspCompletionsEnabled: boolean;

  setAiActionsEnabled: (enabled: boolean) => void;
  setLspCompletionsEnabled: (enabled: boolean) => void;

  addFile: (file: Omit<FileTab, 'id'>) => string;
  removeFile: (id: string) => void;
  setActiveFile: (id: string) => void;
  updateFileContent: (id: string, content: string) => void;
  updateFilePath: (id: string, newPath: string) => void;
  setFileModified: (id: string, modified: boolean) => void;
  getActiveFile: () => FileTab | undefined;
  getLanguageFromPath: (filePath: string) => string;
  openFileByPath: (filePath: string) => Promise<void>;
  saveFile: (id: string) => Promise<boolean>;
  saveActiveFile: () => Promise<boolean>;
  setFontSize: (size: number) => void;
  themeId: VibeThemeId;
  accentColor: string;
  fontFamily: string;
  uiZoom: number;
  setThemeId: (themeId: VibeThemeId) => void;
  setAccentColor: (hex: string) => void;
  setFontFamily: (fontFamily: string) => void;
  setUiZoom: (zoom: number) => void;
  setTabSize: (size: number) => void;
  setWordWrap: (wrap: boolean) => void;
  setMinimap: (show: boolean) => void;
  setLineNumbers: (show: boolean) => void;
  toggleAutocomplete: () => void;
  setAutocompleteEnabled: (enabled: boolean) => void;
  setSelection: (selection: { start: number; end: number } | null) => void;

  /** Open a virtual tab (tutor, etc.) — creates if not exists, activates it */
  openVirtualTab: (kind: VirtualTabKind) => void;
  /** Close a virtual tab by kind */
  closeVirtualTab: (kind: VirtualTabKind) => void;
  /** Check if a virtual tab is the active tab */
  isVirtualTabActive: (kind: VirtualTabKind) => boolean;

  /** Split the editor: show a second file/tab in a right pane */
  splitToRight: (fileId: string) => void;
  /** Close the split view */
  closeSplit: () => void;
}

const getLanguageFromPath = (filePath: string): string => {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const langMap: Record<string, string> = {
    js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
    py: 'python', go: 'go', rs: 'rust', c: 'c', cpp: 'cpp',
    h: 'c', hpp: 'cpp', java: 'java', php: 'php', cs: 'csharp',
    scala: 'scala', html: 'html', htm: 'html', css: 'css',
    scss: 'scss', less: 'less', json: 'json', yaml: 'yaml', yml: 'yaml',
    xml: 'xml', md: 'markdown', markdown: 'markdown',
    sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'powershell',
    dockerfile: 'dockerfile', toml: 'toml', ini: 'ini',
    elf: 'plaintext', exe: 'plaintext', bin: 'plaintext', asm: 'asm', s: 'asm',
    lua: 'lua', r: 'r', m: 'objective-c', mm: 'objective-c',
    sql: 'sql', pl: 'perl', rb: 'ruby', gemspec: 'ruby',
    rake: 'ruby', swift: 'swift', kt: 'kotlin', gradle: 'groovy',
    groovy: 'groovy', dart: 'dart', zig: 'zig', elixir: 'elixir',
    ex: 'elixir', exs: 'elixir', erl: 'erlang', hs: 'haskell',
    clj: 'clojure', lisp: 'lisp', scm: 'scheme', v: 'v',
    nim: 'nim', cr: 'crystal', mj: 'mojo', mojo: 'mojo',
  };
  return langMap[ext] || 'plaintext';
};

export const useEditorStore = create<EditorState>()(
  persist(
    (set, get) => ({
      files: [],
      activeFileId: null,
      virtualTabs: [],
      splitFileId: null,
      fontSize: 14,
      themeId: 'mocha',
      accentColor: DEFAULT_ACCENT_COLOR,
      fontFamily: 'JetBrains Mono, Fira Code, monospace',
      uiZoom: 100,
      tabSize: 2,
      wordWrap: true,
      minimap: true,
      lineNumbers: true,
      autocompleteEnabled: false,
      recentPaths: [],
      selection: null,
      aiActionsEnabled: true,
      lspCompletionsEnabled: true,
      autoSaveMode: 'off',
      autoSaveDelayMs: 1000,
      stickyScroll: true,
      indentGuides: true,
      renderWhitespace: 'none',
      formatOnSave: false,
      lspServersEnabled: false,
      openPaths: [],
      sessionRestored: false,
      userSnippets: [],

      addFile: (file) => {
        if (file.path) {
          const existing = get().files.find(f => f.path === file.path);
          if (existing) {
            set({ activeFileId: existing.id });
            return existing.id;
          }
        }
        const id = crypto.randomUUID();
        const newFile: FileTab = {
          ...file,
          id,
          language: file.language || getLanguageFromPath(file.path),
        };
        set((state) => ({
          files: [...state.files, newFile],
          activeFileId: id,
        }));
        return id;
      },

      removeFile: (id) => {
        set((state) => {
          const newFiles = state.files.filter(f => f.id !== id);
          const newActiveId = state.activeFileId === id
            ? (newFiles[newFiles.length - 1]?.id ?? null)
            : state.activeFileId;
          const newSplitId = state.splitFileId === id ? null : state.splitFileId;
          return { files: newFiles, activeFileId: newActiveId, splitFileId: newSplitId };
        });
      },

      setActiveFile: (id) => set({ activeFileId: id }),

      updateFileContent: (id, content) => {
        set((state) => ({
          files: state.files.map(f => f.id === id ? { ...f, content, isModified: true } : f),
        }));
      },

      updateFilePath: (id, newPath) => {
        const name = newPath.split(/[/\\]/).pop() || 'Untitled';
        const language = getLanguageFromPath(newPath);
        set((state) => ({
          files: state.files.map(f => f.id === id ? { ...f, path: newPath, name, language, isModified: false } : f),
        }));
      },

      setFileModified: (id, modified) => {
        set((state) => ({
          files: state.files.map(f => f.id === id ? { ...f, isModified: modified } : f),
        }));
      },

      getActiveFile: () => {
        const s = get();
        return s.files.find(f => f.id === s.activeFileId);
      },

      getLanguageFromPath: (filePath: string): string => {
        return getLanguageFromPath(filePath);
      },

      openFileByPath: async (filePath: string): Promise<void> => {
        const state = get();
        const existing = state.files.find(f => f.path === filePath);
        if (existing) {
          set({ activeFileId: existing.id });
          return;
        }
        if (isMediaFilePath(filePath)) {
          const exists = await window.electronAPI.fileExists(filePath).catch(() => false);
          if (!exists) {
            log.warn('Media file no longer exists:', filePath);
            return;
          }
          state.addFile({
            path: filePath,
            name: filePath.split(/[\\/]/).pop() || 'Media',
            content: '',
            language: 'plaintext',
            isModified: false,
          });
          return;
        }
        const result = await window.electronAPI.readFile(filePath);
        if (!result.success || result.content === undefined) {
          log.error('Failed to open file:', result.error);
          return;
        }

        // Handle binary files - set binaryInfo to trigger BinaryAnalysisPanel
        if (result.isBinary) {
          const fileSize = result.fileSize ?? 0;
          state.addFile({
            path: filePath,
            name: filePath.split('/').pop() || filePath,
            content: '', // Binary files don't use Monaco content
            language: 'plaintext',
            isModified: false,
            binaryInfo: {
              fileSize,
              hexDump: result.content,
            },
          });
          return;
        }

        const language = getLanguageFromPath(filePath);
        state.addFile({
          path: filePath,
          name: filePath.split('/').pop() || filePath,
          content: result.content,
          language,
          isModified: false,
        });
      },

      saveFile: async (id: string): Promise<boolean> => {
        const file = get().files.find(f => f.id === id);
        if (!file || !file.path || !file.isModified) return false;
        if (file.binaryInfo || isMediaFilePath(file.path)) {
          log.warn('[editorStore] Refusing to save read-only media/binary tab:', file.path);
          return false;
        }
        try {
          const result = await window.electronAPI.writeFile(file.path, file.content);
          if (result.success) {
            set((state) => ({
              files: state.files.map(f => f.id === id ? { ...f, isModified: false } : f),
            }));
            return true;
          }
          log.error('[editorStore] Save failed:', result.error);
          return false;
        } catch (e) {
          log.error('[editorStore] Save error:', e);
          return false;
        }
      },

      saveActiveFile: async (): Promise<boolean> => {
        const activeId = get().activeFileId;
        if (!activeId) return false;
        return get().saveFile(activeId);
      },

      setFontSize: (size) => set({ fontSize: size }),
      setThemeId: (themeId) => set({ themeId: sanitizeThemeId(themeId) }),
      setAccentColor: (hex) => set({ accentColor: sanitizeAccentColor(hex) }),
      setFontFamily: (fontFamily) => set({ fontFamily: (fontFamily || '').slice(0, 120) || 'monospace' }),
      setUiZoom: (zoom) => set({ uiZoom: Math.max(80, Math.min(130, Math.round(Number(zoom) || 100))) }),
      setTabSize: (size) => set({ tabSize: size }),
      setWordWrap: (wrap) => set({ wordWrap: wrap }),
      setMinimap: (show) => set({ minimap: show }),
      setLineNumbers: (show) => set({ lineNumbers: show }),
      toggleAutocomplete: () => set((s) => ({ autocompleteEnabled: !s.autocompleteEnabled })),
      setAutocompleteEnabled: (enabled) => set({ autocompleteEnabled: enabled }),
      setSelection: (selection) => set({ selection }),
      setAiActionsEnabled: (enabled) => set({ aiActionsEnabled: enabled }),
      setLspCompletionsEnabled: (enabled) => set({ lspCompletionsEnabled: enabled }),

      setAutoSaveMode: (mode) => set({ autoSaveMode: mode }),
      setAutoSaveDelayMs: (ms) => set({ autoSaveDelayMs: Math.max(200, ms) }),
      setStickyScroll: (enabled) => set({ stickyScroll: enabled }),
      setIndentGuides: (enabled) => set({ indentGuides: enabled }),
      setRenderWhitespace: (mode) => set({ renderWhitespace: mode }),
      setFormatOnSave: (enabled) => set({ formatOnSave: enabled }),
      setLspServersEnabled: (enabled) => set({ lspServersEnabled: enabled }),

      restoreSession: async () => {
        try {
          const paths = get().openPaths;
          if (!paths || paths.length === 0) return;
          for (const p of paths) {
            if (!p) continue;
            try { await get().openFileByPath(p); }
            catch (e) { log.warn('[editorStore] restoreSession: failed to reopen', p, e); }
          }
        } finally {
          set({ sessionRestored: true });
        }
      },

      togglePinned: (id) => set((state) => ({
        files: state.files.map(f => f.id === id ? { ...f, pinned: !f.pinned } : f),
      })),

      closeOtherFiles: (id) => set((state) => {
        const kept = state.files.filter(f => f.id === id || f.pinned);
        const splitStillOpen = kept.some(f => f.id === state.splitFileId);
        return {
          files: kept,
          activeFileId: id,
          splitFileId: splitStillOpen ? state.splitFileId : null,
        };
      }),

      closeFilesToRight: (id) => set((state) => {
        const idx = state.files.findIndex(f => f.id === id);
        if (idx === -1) return {};
        const kept = state.files.filter((f, i) => i <= idx || f.pinned);
        const stillActive = kept.some(f => f.id === state.activeFileId);
        const splitStillOpen = kept.some(f => f.id === state.splitFileId);
        return {
          files: kept,
          activeFileId: stillActive ? state.activeFileId : id,
          splitFileId: splitStillOpen ? state.splitFileId : null,
        };
      }),

      reorderFiles: (fromId, toId) => set((state) => {
        if (fromId === toId) return {};
        const files = [...state.files];
        const from = files.findIndex(f => f.id === fromId);
        const to = files.findIndex(f => f.id === toId);
        if (from === -1 || to === -1) return {};
        const [moved] = files.splice(from, 1);
        files.splice(to, 0, moved);
        return { files };
      }),

      addSnippet: (snippet) => set((state) => ({
        userSnippets: [...state.userSnippets, { ...snippet, id: crypto.randomUUID() }],
      })),

      updateSnippet: (id, updates) => set((state) => ({
        userSnippets: state.userSnippets.map(s => s.id === id ? { ...s, ...updates } : s),
      })),

      removeSnippet: (id) => set((state) => ({
        userSnippets: state.userSnippets.filter(s => s.id !== id),
      })),

      openVirtualTab: (kind) => {
        const state = get();
        const existing = state.virtualTabs.find((t) => t.kind === kind);
        if (existing) {
          set({ activeFileId: existing.id });
          return;
        }
        const VIRTUAL_TAB_META: Record<VirtualTabKind, { name: string; icon: string }> = {
          tutor: { name: 'Tutor', icon: '🎓' },
          comfyui: { name: 'ComfyUI Graph', icon: '🕸️' },
        };
        const meta = VIRTUAL_TAB_META[kind];
        const vt: VirtualTab = { id: `__virtual_${kind}`, kind, name: meta.name, icon: meta.icon };
        set((s) => ({
          virtualTabs: [...s.virtualTabs, vt],
          activeFileId: vt.id,
        }));
      },

      closeVirtualTab: (kind) => {
        const id = `__virtual_${kind}`;
        set((s) => {
          const newVirtual = s.virtualTabs.filter((t) => t.kind !== kind);
          const newActiveId = s.activeFileId === id
            ? (s.files[s.files.length - 1]?.id ?? newVirtual[0]?.id ?? null)
            : s.activeFileId;
          return { virtualTabs: newVirtual, activeFileId: newActiveId };
        });
      },

      isVirtualTabActive: (kind) => {
        return get().activeFileId === `__virtual_${kind}`;
      },

      splitToRight: (fileId) => set({ splitFileId: fileId }),
      closeSplit: () => set({ splitFileId: null }),
    }),
    {
      name: 'vibe-editor',
      storage: editorPersistStorage,
      partialize: (state) => ({
        fontSize: state.fontSize,
        themeId: state.themeId,
        accentColor: state.accentColor,
        fontFamily: state.fontFamily,
        uiZoom: state.uiZoom,
        tabSize: state.tabSize,
        wordWrap: state.wordWrap,
        minimap: state.minimap,
        lineNumbers: state.lineNumbers,
        autocompleteEnabled: state.autocompleteEnabled,
        aiActionsEnabled: state.aiActionsEnabled,
        lspCompletionsEnabled: state.lspCompletionsEnabled,
        recentPaths: state.sessionRestored
          ? (state.files || []).slice(0, 10).map(f => f.path).filter(Boolean)
          : state.recentPaths,
        autoSaveMode: state.autoSaveMode,
        autoSaveDelayMs: state.autoSaveDelayMs,
        stickyScroll: state.stickyScroll,
        indentGuides: state.indentGuides,
        renderWhitespace: state.renderWhitespace,
        formatOnSave: state.formatOnSave,
        lspServersEnabled: state.lspServersEnabled,
        userSnippets: state.userSnippets,
        // Defer persisting openPaths until restoreSession() has finished so startup
        // settings changes before restore do not wipe the saved session tab list.
        openPaths: state.sessionRestored
          ? (state.files || []).map(f => f.path).filter(Boolean)
          : state.openPaths,
      }),
    }
  )
);
