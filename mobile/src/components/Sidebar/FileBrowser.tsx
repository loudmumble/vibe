import React, { useState, useCallback } from 'react';
import { View, Text, TouchableOpacity, FlatList, StyleSheet, ActivityIndicator, Platform, TextInput } from 'react-native';
import { Paths, Directory, File } from 'expo-file-system';
import { useEditorStore } from '../../stores/editorStore';
import { useLayoutStore } from '../../stores/layoutStore';
import { rpc } from '../../services/transport';
import { colors } from '../../theme/colors';

interface FileEntry {
  name: string;
  uri: string;
  isDirectory: boolean;
}

type FileSource = 'phone' | 'remote';

/** A directory entry from the desktop backend's `file:list-dir` channel. */
interface RemoteEntry {
  name: string;
  isDirectory: boolean;
  path: string;
  size: number;
}

const FILE_ICONS: Record<string, string> = {
  js: '📄', jsx: '📄', ts: '📄', tsx: '📄',
  py: '🐍', go: '🔵', rs: '🦀', c: '⚙️', cpp: '⚙️',
  json: '📋', yaml: '📋', yml: '📋', toml: '📋',
  md: '📝', html: '🌐', css: '🎨', sh: '🖥️',
  default: '📄', folder: '📁', folderOpen: '📂',
};

function getIcon(name: string, isDir: boolean, isOpen: boolean): string {
  if (isDir) return isOpen ? FILE_ICONS.folderOpen : FILE_ICONS.folder;
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return FILE_ICONS[ext] || FILE_ICONS.default;
}

function getNameFromUri(uri: string): string {
  // Strip trailing slash, then get last segment, then decode
  const cleaned = uri.replace(/\/+$/, '');
  const lastSegment = cleaned.split('/').pop() || '';
  try {
    return decodeURIComponent(lastSegment);
  } catch {
    return lastSegment;
  }
}

interface FileBrowserProps {
  onFileOpened?: () => void;
}

export function FileBrowser({ onFileOpened }: FileBrowserProps = {}) {
  const [currentUri, setCurrentUri] = useState(Paths.document.uri);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const isAtRoot = currentUri === Paths.document.uri;
  const addFile = useEditorStore((s) => s.addFile);
  const setActivePanel = useLayoutStore((s) => s.setActivePanel);

  // Remote (desktop host) browse — over the bridge via rpc('file:list-dir' | 'file:read').
  const [source, setSource] = useState<FileSource>('phone');
  const [remotePath, setRemotePath] = useState('/');
  const [remotePathInput, setRemotePathInput] = useState('/');
  const [remoteEntries, setRemoteEntries] = useState<RemoteEntry[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);
  const [newRemoteFileName, setNewRemoteFileName] = useState('');
  const [showNewRemote, setShowNewRemote] = useState(false);
  const [selectedRemoteEntry, setSelectedRemoteEntry] = useState<RemoteEntry | null>(null);
  const [renameRemoteValue, setRenameRemoteValue] = useState('');

  const loadRemoteDir = useCallback(async (dirPath: string) => {
    setRemoteLoading(true);
    setRemoteError(null);
    const res = await rpc<{ success: boolean; files?: RemoteEntry[]; error?: string }>('file:list-dir', [dirPath]);
    if (!res.success || !res.result?.success) {
      setRemoteError(res.error ?? res.result?.error ?? 'Failed to list directory');
      setRemoteLoading(false);
      return;
    }
    const files = (res.result.files ?? []).filter((e) => !(e.name.startsWith('.') && e.name !== '.env'));
    files.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    setRemoteEntries(files);
    setRemotePath(dirPath);
    setRemotePathInput(dirPath);
    setRemoteLoading(false);
  }, []);

  const navigateUpRemote = useCallback(() => {
    const parent = remotePath.replace(/\/[^/]+\/?$/, '') || '/';
    if (parent !== remotePath) void loadRemoteDir(parent);
  }, [remotePath, loadRemoteDir]);

  const notifyFileOpened = useCallback(() => {
    setActivePanel('editor');
    onFileOpened?.();
  }, [setActivePanel, onFileOpened]);

  const openRemoteFile = useCallback(async (entry: RemoteEntry) => {
    if (entry.isDirectory) { void loadRemoteDir(entry.path); return; }
    const res = await rpc<{ success: boolean; content?: string; error?: string }>('file:read', [entry.path]);
    if (!res.success || !res.result?.success || res.result.content == null) {
      setRemoteError(res.error ?? res.result?.error ?? 'Failed to read file');
      return;
    }
    addFile({
      name: entry.name,
      path: entry.path,
      content: res.result.content,
      language: '',
      isModified: false,
      isRemote: true,
    });
    notifyFileOpened();
  }, [addFile, notifyFileOpened, loadRemoteDir]);

  const linkRemoteFolderToDesktop = useCallback(async () => {
    const res = await rpc<{ success: boolean; error?: string }>('orchestrator:set-cwd', [remotePath]);
    if (res.success && res.result?.success !== false) {
      setRemoteNotice(`Linked desktop workspace to ${remotePath}`);
      setTimeout(() => setRemoteNotice(null), 3000);
    } else {
      setRemoteError(res.error ?? res.result?.error ?? 'Failed to link workspace');
    }
  }, [remotePath]);

  const createRemoteFile = useCallback(async () => {
    const name = newRemoteFileName.trim();
    if (!name || name.includes('/') || name.includes('..')) {
      setRemoteError('Invalid filename');
      return;
    }
    const target = `${remotePath.replace(/\/+$/, '')}/${name}`;
    const res = await rpc<{ success: boolean; error?: string }>('file:write', [target, '']);
    if (!res.success || !res.result?.success) {
      setRemoteError(res.error ?? res.result?.error ?? 'Failed to create file');
      return;
    }
    setNewRemoteFileName('');
    setShowNewRemote(false);
    await loadRemoteDir(remotePath);
    addFile({ name, path: target, content: '', language: '', isModified: false, isRemote: true });
    notifyFileOpened();
  }, [newRemoteFileName, remotePath, loadRemoteDir, addFile, notifyFileOpened]);

  const handleRenameRemote = useCallback(async () => {
    if (!selectedRemoteEntry) return;
    const nextName = renameRemoteValue.trim();
    if (!nextName || nextName.includes('/') || nextName.includes('..')) {
      setRemoteError('Invalid new name');
      return;
    }
    const parent = selectedRemoteEntry.path.replace(/\/[^/]+$/, '');
    const nextPath = `${parent}/${nextName}`;
    const res = await rpc<{ success: boolean; error?: string }>('file:rename', [selectedRemoteEntry.path, nextPath]);
    if (!res.success || !res.result?.success) {
      setRemoteError(res.error ?? res.result?.error ?? 'Rename failed');
    } else {
      setSelectedRemoteEntry(null);
      await loadRemoteDir(remotePath);
    }
  }, [selectedRemoteEntry, renameRemoteValue, remotePath, loadRemoteDir]);

  const handleDeleteRemote = useCallback(async () => {
    if (!selectedRemoteEntry) return;
    const res = await rpc<{ success: boolean; error?: string }>('file:delete', [selectedRemoteEntry.path]);
    if (!res.success || !res.result?.success) {
      setRemoteError(res.error ?? res.result?.error ?? 'Delete failed');
    } else {
      setSelectedRemoteEntry(null);
      await loadRemoteDir(remotePath);
    }
  }, [selectedRemoteEntry, remotePath, loadRemoteDir]);

  const switchSource = useCallback((next: FileSource) => {
    setSource(next);
    if (next === 'remote' && remoteEntries.length === 0 && !remoteError) {
      if (remotePath === '/') {
        void rpc<{ success: boolean; state?: { cwd?: string } }>('orchestrator:state').then((stateRes) => {
          const initialDir = stateRes.success && stateRes.result?.success && stateRes.result.state?.cwd
            ? stateRes.result.state.cwd
            : remotePath;
          void loadRemoteDir(initialDir);
        });
      } else {
        void loadRemoteDir(remotePath);
      }
    }
  }, [remoteEntries.length, remoteError, remotePath, loadRemoteDir]);

  const loadDirectory = useCallback((dirUri: string) => {
    setLoading(true);
    try {
      const dir = new Directory(dirUri);
      if (!dir.exists) {
        setEntries([]);
        setCurrentUri(dirUri);
        return;
      }

      const items = dir.list();
      const fileEntries: FileEntry[] = [];

      for (const item of items) {
        const name = getNameFromUri(item.uri);
        if (name.startsWith('.') && name !== '.env') continue;
        const isDir = item instanceof Directory;
        fileEntries.push({ name, uri: item.uri, isDirectory: isDir });
      }

      // Sort: dirs first, then files alphabetically
      fileEntries.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      setEntries(fileEntries);
      setCurrentUri(dirUri);
    } catch (err) {
      console.warn('Failed to read directory:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    loadDirectory(currentUri);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load initial directory once on mount
  }, []);

  const navigateUp = useCallback(() => {
    const parent = currentUri.replace(/\/[^/]+\/?$/, '');
    if (parent && parent !== currentUri) {
      loadDirectory(parent);
    }
  }, [currentUri, loadDirectory]);

  const handleFilePress = async (entry: FileEntry) => {
    if (entry.isDirectory) {
      loadDirectory(entry.uri);
      return;
    }

    // Open file using new File class
    try {
      const file = new File(entry.uri);
      const content = await file.text();
      addFile({
        name: entry.name,
        path: entry.uri,
        content,
        language: '',
        isModified: false,
        isRemote: false,
      });
      notifyFileOpened(); // Switch to Editor tab after opening file on mobile
    } catch (err) {
      console.warn('Failed to read file:', err);
    }
  };

  const pickExternalFile = async () => {
    try {
      const result = await File.pickFileAsync();
      const picked = Array.isArray(result) ? result[0] : result;
      if (picked) {
        const name = getNameFromUri(picked.uri);
        const content = await picked.text();
        addFile({
          name,
          path: picked.uri,
          content,
          language: '',
          isModified: false,
          isRemote: false,
        });
        notifyFileOpened();
      }
    } catch (err) {
      console.warn('File picker cancelled or failed:', err);
    }
  };

  const renderItem = ({ item }: { item: FileEntry }) => (
    <TouchableOpacity style={styles.fileRow} onPress={() => handleFilePress(item)}>
      <Text style={styles.fileIcon}>{getIcon(item.name, item.isDirectory, false)}</Text>
      <Text
        style={[styles.fileName, item.isDirectory && styles.dirName]}
        numberOfLines={1}
      >
        {item.name}
      </Text>
      {item.isDirectory && <Text style={styles.dirChevron}>{'›'}</Text>}
    </TouchableOpacity>
  );

  const renderRemoteItem = ({ item }: { item: RemoteEntry }) => (
    <TouchableOpacity
      style={styles.fileRow}
      onPress={() => openRemoteFile(item)}
      onLongPress={() => {
        setSelectedRemoteEntry(item);
        setRenameRemoteValue(item.name);
      }}
    >
      <Text style={styles.fileIcon}>{getIcon(item.name, item.isDirectory, false)}</Text>
      <Text style={[styles.fileName, item.isDirectory && styles.dirName]} numberOfLines={1}>
        {item.name}
      </Text>
      {item.isDirectory && <Text style={styles.dirChevron}>{'›'}</Text>}
    </TouchableOpacity>
  );

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Files</Text>
        <View style={styles.headerActions}>
          {source === 'phone' ? (
            <>
              <TouchableOpacity onPress={pickExternalFile} style={styles.refreshBtn}>
                <Text style={styles.refreshText}>{'📂'}</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => loadDirectory(currentUri)} style={styles.refreshBtn}>
                <Text style={styles.refreshText}>{'↻'}</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <TouchableOpacity onPress={linkRemoteFolderToDesktop} style={styles.refreshBtn}>
                <Text style={[styles.refreshText, { color: colors.green, fontSize: 11 }]}>Link CWD</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => setShowNewRemote((v) => !v)} style={styles.refreshBtn}>
                <Text style={styles.refreshText}>{'+'}</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => loadRemoteDir(remotePath)} style={styles.refreshBtn}>
                <Text style={styles.refreshText}>{'↻'}</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      </View>

      {/* Source toggle: this phone vs the connected desktop host */}
      <View style={styles.sourceToggle}>
        <TouchableOpacity
          style={[styles.sourceBtn, source === 'phone' && styles.sourceBtnActive]}
          onPress={() => switchSource('phone')}
        >
          <Text style={[styles.sourceBtnText, source === 'phone' && styles.sourceBtnTextActive]}>📱 Phone</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.sourceBtn, source === 'remote' && styles.sourceBtnActive]}
          onPress={() => switchSource('remote')}
        >
          <Text style={[styles.sourceBtnText, source === 'remote' && styles.sourceBtnTextActive]}>🖥️ Host</Text>
        </TouchableOpacity>
      </View>

      {source === 'phone' ? (
        <>
          {/* Breadcrumb with go-up */}
          <View style={styles.breadcrumb}>
            {!isAtRoot && (
              <TouchableOpacity onPress={navigateUp} style={styles.upBtn}>
                <Text style={styles.upBtnText}>{'↑'}</Text>
              </TouchableOpacity>
            )}
            <Text style={styles.breadcrumbText} numberOfLines={1}>
              {getNameFromUri(currentUri) || 'Documents'}
            </Text>
          </View>

          {loading ? (
            <View style={styles.loadingContainer}>
              <ActivityIndicator color={colors.mauve} />
            </View>
          ) : (
            <FlatList
              data={entries}
              keyExtractor={(item) => item.uri}
              renderItem={renderItem}
              style={styles.list}
            />
          )}
        </>
      ) : (
        <>
          {/* Editable remote path + go-up */}
          <View style={styles.breadcrumb}>
            <TouchableOpacity onPress={navigateUpRemote} style={styles.upBtn}>
              <Text style={styles.upBtnText}>{'↑'}</Text>
            </TouchableOpacity>
            <TextInput
              style={styles.remotePathInput}
              value={remotePathInput}
              onChangeText={setRemotePathInput}
              onSubmitEditing={() => loadRemoteDir(remotePathInput.trim() || '/')}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="/home/user/project"
              placeholderTextColor={colors.overlay0}
            />
          </View>

          {showNewRemote && (
            <View style={[styles.breadcrumb, { gap: 6 }]}>
              <TextInput
                style={styles.remotePathInput}
                value={newRemoteFileName}
                onChangeText={setNewRemoteFileName}
                placeholder="new-file.ts"
                placeholderTextColor={colors.overlay0}
                autoCapitalize="none"
                autoCorrect={false}
                onSubmitEditing={createRemoteFile}
              />
              <TouchableOpacity onPress={createRemoteFile} style={styles.upBtn}>
                <Text style={[styles.upBtnText, { color: colors.green }]}>Create</Text>
              </TouchableOpacity>
            </View>
          )}

          {selectedRemoteEntry && (
            <View style={[styles.breadcrumb, { flexDirection: 'column', alignItems: 'stretch', gap: 6 }]}>
              <Text style={{ color: colors.text, fontSize: 11 }}>
                Selected: {selectedRemoteEntry.name} (long-press any file to rename/delete)
              </Text>
              <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
                <TextInput
                  style={styles.remotePathInput}
                  value={renameRemoteValue}
                  onChangeText={setRenameRemoteValue}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <TouchableOpacity onPress={handleRenameRemote} style={styles.upBtn}>
                  <Text style={[styles.upBtnText, { color: colors.blue }]}>Rename</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={handleDeleteRemote} style={styles.upBtn}>
                  <Text style={[styles.upBtnText, { color: colors.red }]}>Delete</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setSelectedRemoteEntry(null)} style={styles.upBtn}>
                  <Text style={styles.upBtnText}>✕</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {remoteNotice && <Text style={[styles.remoteError, { color: colors.green }]}>{remoteNotice}</Text>}
          {remoteError && <Text style={styles.remoteError}>{remoteError}</Text>}

          {remoteLoading ? (
            <View style={styles.loadingContainer}>
              <ActivityIndicator color={colors.mauve} />
            </View>
          ) : (
            <FlatList
              data={remoteEntries}
              keyExtractor={(item) => item.path}
              renderItem={renderRemoteItem}
              style={styles.list}
            />
          )}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.mantle,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
  },
  headerTitle: {
    color: colors.text,
    fontWeight: '700',
    fontSize: 14,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  refreshBtn: {
    padding: 4,
  },
  refreshText: {
    color: colors.subtext0,
    fontSize: 18,
  },
  sourceToggle: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    backgroundColor: colors.mantle,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
  },
  sourceBtn: {
    flex: 1,
    paddingVertical: 5,
    borderRadius: 4,
    backgroundColor: colors.surface0,
    alignItems: 'center',
  },
  sourceBtnActive: {
    backgroundColor: colors.mauve,
  },
  sourceBtnText: {
    color: colors.subtext0,
    fontSize: 11,
    fontWeight: '600',
  },
  sourceBtnTextActive: {
    color: colors.crust,
  },
  remotePathInput: {
    flex: 1,
    color: colors.text,
    fontSize: 11,
    paddingVertical: 0,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  remoteError: {
    color: colors.red,
    fontSize: 11,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  breadcrumb: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 4,
    backgroundColor: colors.crust,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
  },
  breadcrumbText: {
    color: colors.overlay0,
    fontSize: 10,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  list: {
    flex: 1,
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.surface0,
  },
  fileIcon: {
    fontSize: 14,
    width: 20,
    textAlign: 'center',
  },
  fileName: {
    color: colors.text,
    fontSize: 13,
    flex: 1,
  },
  dirName: {
    color: colors.blue,
    fontWeight: '500',
  },
  dirChevron: {
    color: colors.overlay0,
    fontSize: 16,
    fontWeight: '600',
  },
  upBtn: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    marginRight: 4,
    backgroundColor: colors.surface0,
    borderRadius: 4,
  },
  upBtnText: {
    color: colors.blue,
    fontSize: 12,
    fontWeight: '700',
  },
});
