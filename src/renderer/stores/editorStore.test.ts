// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useEditorStore } from './editorStore';

describe('editorStore — untitled tabs, Save As path update, split cleanup, session restore (D-45, D-64)', () => {
  beforeEach(() => {
    localStorage.clear();
    useEditorStore.setState({
      files: [],
      activeFileId: null,
      splitFileId: null,
      openPaths: [],
      recentPaths: [],
      sessionRestored: false,
    });
  });

  it('allows creating multiple untitled tabs with empty paths while deduplicating real file paths', () => {
    const store = useEditorStore.getState();

    const u1 = store.addFile({ name: 'Untitled', path: '', content: 'first', language: 'plaintext', isModified: false });
    const u2 = store.addFile({ name: 'Untitled', path: '', content: 'second', language: 'plaintext', isModified: false });

    expect(u1).not.toBe(u2);
    expect(useEditorStore.getState().files).toHaveLength(2);

    const f1 = store.addFile({ name: 'app.ts', path: '/proj/app.ts', content: 'export {}', language: '', isModified: false });
    const f1Dup = store.addFile({ name: 'app.ts', path: '/proj/app.ts', content: 'export {}', language: '', isModified: false });

    expect(f1Dup).toBe(f1);
    expect(useEditorStore.getState().files).toHaveLength(3);
    expect(useEditorStore.getState().activeFileId).toBe(f1);
  });

  it('updateFilePath updates path, name, language, and clears isModified (Save As)', () => {
    const store = useEditorStore.getState();
    const id = store.addFile({ name: 'Untitled', path: '', content: 'print(1)', language: 'plaintext', isModified: true });

    store.updateFilePath(id, '/workspace/scripts/solve.py');

    const updated = useEditorStore.getState().files.find(f => f.id === id);
    expect(updated).toBeDefined();
    expect(updated!.path).toBe('/workspace/scripts/solve.py');
    expect(updated!.name).toBe('solve.py');
    expect(updated!.language).toBe('python');
    expect(updated!.isModified).toBe(false);
  });

  it('clears splitFileId when the split file is closed via removeFile, closeOtherFiles, or closeFilesToRight', () => {
    const store = useEditorStore.getState();
    const id1 = store.addFile({ name: 'a.ts', path: '/a.ts', content: '', language: 'typescript', isModified: false });
    const id2 = store.addFile({ name: 'b.ts', path: '/b.ts', content: '', language: 'typescript', isModified: false });
    const id3 = store.addFile({ name: 'c.ts', path: '/c.ts', content: '', language: 'typescript', isModified: false });

    store.splitToRight(id2);
    expect(useEditorStore.getState().splitFileId).toBe(id2);
    store.removeFile(id2);
    expect(useEditorStore.getState().splitFileId).toBeNull();

    store.splitToRight(id3);
    store.closeOtherFiles(id1);
    expect(useEditorStore.getState().splitFileId).toBeNull();

    const id4 = store.addFile({ name: 'd.ts', path: '/d.ts', content: '', language: 'typescript', isModified: false });
    store.splitToRight(id4);
    store.closeFilesToRight(id1);
    expect(useEditorStore.getState().splitFileId).toBeNull();
  });

  it('defers overwriting persisted openPaths until restoreSession() completes', async () => {
    const readFileMock = vi.fn().mockResolvedValue({ success: true, content: 'hello' });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: { readFile: readFileMock },
    });

    // Simulate hydrated openPaths before restoreSession() has run
    useEditorStore.setState({ openPaths: ['/proj/one.ts', '/proj/two.ts'], sessionRestored: false });
    // Trigger a settings write prior to restoreSession()
    useEditorStore.getState().setFontSize(16);

    const persistedBefore = JSON.parse(localStorage.getItem('vibe-editor') || '{}');
    expect(persistedBefore.state?.openPaths).toEqual(['/proj/one.ts', '/proj/two.ts']);

    await useEditorStore.getState().restoreSession();
    expect(useEditorStore.getState().sessionRestored).toBe(true);
    expect(useEditorStore.getState().files.map(f => f.path)).toEqual(['/proj/one.ts', '/proj/two.ts']);

    // Closing one file after restoreSession updates persisted openPaths
    const firstId = useEditorStore.getState().files[0].id;
    useEditorStore.getState().removeFile(firstId);
    const persistedAfter = JSON.parse(localStorage.getItem('vibe-editor') || '{}');
    expect(persistedAfter.state?.openPaths).toEqual(['/proj/two.ts']);
  });
});
