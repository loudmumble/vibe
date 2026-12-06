import React, { useState, useCallback } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, SectionList,
  StyleSheet, ActivityIndicator, Platform,
} from 'react-native';
import { Paths, Directory, File } from 'expo-file-system';
import { useEditorStore } from '../../stores/editorStore';
import { colors } from '../../theme/colors';

interface SearchResult {
  file: string;
  fileName: string;
  line: number;
  content: string;
}

interface GroupedSection {
  title: string;
  filePath: string;
  data: SearchResult[];
}

const TEXT_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'c', 'cpp', 'h', 'hpp',
  'java', 'rb', 'sh', 'bash', 'md', 'json', 'yaml', 'yml', 'toml',
  'html', 'css', 'sql', 'xml', 'ini', 'cfg', 'env', 'txt', 'log',
]);

const MAX_RESULTS = 200;
const MAX_FILE_SIZE = 512 * 1024; // 512KB — skip large files

function getExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function isSearchableFile(name: string): boolean {
  return TEXT_EXTENSIONS.has(getExtension(name));
}

/**
 * Recursively collect all searchable files from a directory.
 * Uses the new expo-file-system v55 Directory/File API.
 */
function collectFiles(dir: Directory, maxDepth: number = 6): File[] {
  if (maxDepth <= 0) return [];
  const results: File[] = [];

  try {
    const entries = dir.list();
    for (const entry of entries) {
      const name = entry.uri.replace(/\/+$/, '').split('/').pop() || '';
      if (name.startsWith('.') || name === 'node_modules' || name === '__pycache__') continue;

      if (entry instanceof Directory) {
        results.push(...collectFiles(entry, maxDepth - 1));
      } else if (entry instanceof File && isSearchableFile(name)) {
        if (entry.size <= MAX_FILE_SIZE) {
          results.push(entry);
        }
      }
    }
  } catch {
    // Permission denied or other FS errors — skip silently
  }

  return results;
}

export function SearchPanel() {
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [results, setResults] = useState<GroupedSection[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [resultCount, setResultCount] = useState(0);
  const { addFile, setActiveFile, files } = useEditorStore();

  const search = useCallback(async () => {
    const trimmed = query.trim();
    if (!trimmed) return;

    setIsSearching(true);
    setResults([]);
    setResultCount(0);

    try {
      const rootDir = new Directory(Paths.document.uri);
      const searchableFiles = collectFiles(rootDir);

      const searchQuery = caseSensitive ? trimmed : trimmed.toLowerCase();
      const grouped: Record<string, SearchResult[]> = {};
      let total = 0;

      for (const file of searchableFiles) {
        if (total >= MAX_RESULTS) break;

        try {
          const content = await file.text();
          const lines = content.split('\n');
          const fileName = file.uri.replace(/\/+$/, '').split('/').pop() || '';

          for (let i = 0; i < lines.length && total < MAX_RESULTS; i++) {
            const line = lines[i];
            const compareLine = caseSensitive ? line : line.toLowerCase();
            if (compareLine.includes(searchQuery)) {
              const result: SearchResult = {
                file: file.uri,
                fileName,
                line: i + 1,
                content: line.trim().slice(0, 200),
              };
              if (!grouped[file.uri]) grouped[file.uri] = [];
              grouped[file.uri].push(result);
              total++;
            }
          }
        } catch {
          // Skip unreadable files
        }
      }

      const sections: GroupedSection[] = Object.entries(grouped).map(([filePath, data]) => ({
        title: data[0].fileName,
        filePath,
        data,
      }));

      setResults(sections);
      setResultCount(total);
    } catch (err) {
      console.warn('Search error:', err);
    } finally {
      setIsSearching(false);
    }
  }, [query, caseSensitive]);

  const openResult = useCallback(async (result: SearchResult) => {
    // Check if already open
    const existing = files.find(f => f.path === result.file);
    if (existing) {
      setActiveFile(existing.id);
      return;
    }

    try {
      const file = new File(result.file);
      const content = await file.text();
      addFile({
        name: result.fileName,
        path: result.file,
        content,
        language: '',
        isModified: false,
      });
    } catch (err) {
      console.warn('Failed to open file:', err);
    }
  }, [files, addFile, setActiveFile]);

  const renderItem = ({ item }: { item: SearchResult }) => (
    <TouchableOpacity style={styles.resultRow} onPress={() => openResult(item)}>
      <Text style={styles.lineNumber}>{item.line}</Text>
      <Text style={styles.resultContent} numberOfLines={1}>{item.content}</Text>
    </TouchableOpacity>
  );

  const renderSectionHeader = ({ section }: { section: GroupedSection }) => (
    <View style={styles.sectionHeader}>
      <Text style={styles.sectionIcon}>📄</Text>
      <Text style={styles.sectionTitle} numberOfLines={1}>{section.title}</Text>
      <Text style={styles.sectionCount}>{section.data.length}</Text>
    </View>
  );

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerIcon}>🔎</Text>
        <Text style={styles.headerTitle}>Search</Text>
      </View>

      {/* Search input */}
      <View style={styles.searchBar}>
        <TextInput
          style={styles.searchInput}
          value={query}
          onChangeText={setQuery}
          onSubmitEditing={search}
          placeholder="Search in files..."
          placeholderTextColor={colors.overlay0}
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="search"
        />
        <TouchableOpacity
          style={[styles.toggleBtn, caseSensitive && styles.toggleBtnActive]}
          onPress={() => setCaseSensitive(p => !p)}
        >
          <Text style={[styles.toggleText, caseSensitive && styles.toggleTextActive]}>Aa</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.searchBtn} onPress={search}>
          <Text style={styles.searchBtnText}>Go</Text>
        </TouchableOpacity>
      </View>

      {/* Status bar */}
      {(isSearching || resultCount > 0) && (
        <View style={styles.statusBar}>
          {isSearching ? (
            <ActivityIndicator size="small" color={colors.mauve} />
          ) : (
            <Text style={styles.statusText}>
              {resultCount} result{resultCount !== 1 ? 's' : ''} in {results.length} file{results.length !== 1 ? 's' : ''}
              {resultCount >= MAX_RESULTS ? ` (limit ${MAX_RESULTS})` : ''}
            </Text>
          )}
        </View>
      )}

      {/* Results */}
      <SectionList
        sections={results}
        keyExtractor={(item, idx) => `${item.file}:${item.line}:${idx}`}
        renderItem={renderItem}
        renderSectionHeader={renderSectionHeader}
        style={styles.resultsList}
        stickySectionHeadersEnabled
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          !isSearching && query.trim() ? (
            <View style={styles.emptyContainer}>
              <Text style={styles.emptyText}>No results found</Text>
            </View>
          ) : !isSearching ? (
            <View style={styles.emptyContainer}>
              <Text style={styles.emptyText}>Search across all files in the document directory</Text>
            </View>
          ) : null
        }
      />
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
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
  },
  headerIcon: { fontSize: 14 },
  headerTitle: { color: colors.text, fontWeight: '700', fontSize: 14 },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 6,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
  },
  searchInput: {
    flex: 1,
    color: colors.text,
    fontSize: 13,
    paddingHorizontal: 8,
    paddingVertical: Platform.OS === 'ios' ? 6 : 4,
    backgroundColor: colors.surface0,
    borderRadius: 6,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  toggleBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
    backgroundColor: colors.surface0,
  },
  toggleBtnActive: {
    backgroundColor: colors.mauve,
  },
  toggleText: {
    color: colors.subtext0,
    fontSize: 12,
    fontWeight: '700',
  },
  toggleTextActive: {
    color: colors.crust,
  },
  searchBtn: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 4,
    backgroundColor: colors.blue,
  },
  searchBtnText: {
    color: colors.crust,
    fontSize: 12,
    fontWeight: '700',
  },
  statusBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 4,
    backgroundColor: colors.crust,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
  },
  statusText: {
    color: colors.overlay0,
    fontSize: 11,
  },
  resultsList: {
    flex: 1,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    backgroundColor: colors.crust,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.surface0,
  },
  sectionIcon: { fontSize: 12 },
  sectionTitle: {
    flex: 1,
    color: colors.blue,
    fontSize: 12,
    fontWeight: '600',
  },
  sectionCount: {
    color: colors.overlay0,
    fontSize: 10,
    backgroundColor: colors.surface0,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8,
    overflow: 'hidden',
  },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.surface0,
  },
  lineNumber: {
    color: colors.overlay0,
    fontSize: 10,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    width: 32,
    textAlign: 'right',
  },
  resultContent: {
    flex: 1,
    color: colors.text,
    fontSize: 12,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  emptyContainer: {
    paddingVertical: 32,
    alignItems: 'center',
  },
  emptyText: {
    color: colors.subtext0,
    fontSize: 13,
    textAlign: 'center',
    paddingHorizontal: 24,
  },
});
