import { create } from 'zustand';
import type { FileTab } from '../types/editor';

const getLanguageFromPath = (filePath: string): string => {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const langMap: Record<string, string> = {
    js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
    py: 'python', go: 'go', rs: 'rust', c: 'c', cpp: 'cpp',
    h: 'c', hpp: 'cpp', java: 'java', json: 'json', yaml: 'yaml', yml: 'yaml',
    xml: 'xml', md: 'markdown', sh: 'shell', bash: 'shell',
    html: 'html', css: 'css', sql: 'sql', rb: 'ruby', asm: 'asm',
    toml: 'toml', ini: 'ini', dockerfile: 'dockerfile',
  };
  return langMap[ext] || 'plaintext';
};

let nextId = 1;
function genId(): string {
  return `file-${Date.now()}-${nextId++}`;
}

interface EditorState {
  files: FileTab[];
  activeFileId: string | null;
  fontSize: number;
  wordWrap: boolean;

  addFile: (file: Omit<FileTab, 'id'>) => string;
  removeFile: (id: string) => void;
  setActiveFile: (id: string) => void;
  updateFileContent: (id: string, content: string) => void;
  setFileModified: (id: string, modified: boolean) => void;
  getActiveFile: () => FileTab | undefined;
  setFontSize: (size: number) => void;
  setWordWrap: (wrap: boolean) => void;
}

export const useEditorStore = create<EditorState>()((set, get) => ({
  files: [],
  activeFileId: null,
  fontSize: 14,
  wordWrap: true,

  addFile: (file) => {
    const existing = get().files.find(f => f.path === file.path && file.path !== '');
    if (existing) {
      set({ activeFileId: existing.id });
      return existing.id;
    }
    const id = genId();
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
      return { files: newFiles, activeFileId: newActiveId };
    });
  },

  setActiveFile: (id) => set({ activeFileId: id }),

  updateFileContent: (id, content) => {
    set((state) => ({
      files: state.files.map(f => f.id === id ? { ...f, content, isModified: true } : f),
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

  setFontSize: (size) => set({ fontSize: size }),
  setWordWrap: (wrap) => set({ wordWrap: wrap }),
}));
