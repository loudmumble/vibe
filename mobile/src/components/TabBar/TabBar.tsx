import React, { useState } from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet } from 'react-native';
import { useEditorStore } from '../../stores/editorStore';
import { saveFileToDevice } from '../../services/fileSaver';
import { colors } from '../../theme/colors';

export function TabBar() {
  const { files, activeFileId, setActiveFile, removeFile, addFile, getActiveFile } = useEditorStore();
  const [saveStatus, setSaveStatus] = useState<string | null>(null);

  return (
    <View style={styles.container}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.scrollArea}>
        {files.map((file) => (
          <TouchableOpacity
            key={file.id}
            style={[styles.tab, activeFileId === file.id && styles.tabActive]}
            onPress={() => setActiveFile(file.id)}
            onLongPress={() => removeFile(file.id)}
          >
            {file.isModified && <View style={styles.modifiedDot} />}
            <Text
              style={[styles.tabText, activeFileId === file.id && styles.tabTextActive]}
              numberOfLines={1}
            >
              {file.name}
            </Text>
          </TouchableOpacity>
        ))}
      </ScrollView>
      <TouchableOpacity
        style={styles.actionBtn}
        onPress={async () => {
          const file = getActiveFile();
          if (!file) return;
          setSaveStatus('saving');
          const result = await saveFileToDevice(file.name, file.content);
          setSaveStatus(result.success ? 'saved' : 'error');
          setTimeout(() => setSaveStatus(null), 2000);
        }}
      >
        <Text style={[styles.actionText, saveStatus === 'saved' && { color: colors.green }]}>
          {saveStatus === 'saving' ? '...' : saveStatus === 'saved' ? '✓' : '💾'}
        </Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={styles.actionBtn}
        onPress={() => addFile({ name: 'Untitled', path: '', content: '', language: 'plaintext', isModified: false })}
      >
        <Text style={styles.actionText}>+</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    backgroundColor: colors.mantle,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
    height: 36,
    alignItems: 'center',
  },
  scrollArea: {
    flex: 1,
  },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRightWidth: 1,
    borderRightColor: colors.surface0,
    gap: 6,
  },
  tabActive: {
    backgroundColor: colors.base,
    borderBottomWidth: 2,
    borderBottomColor: colors.mauve,
  },
  tabText: {
    color: colors.subtext0,
    fontSize: 12,
    maxWidth: 100,
  },
  tabTextActive: {
    color: colors.text,
    fontWeight: '600',
  },
  modifiedDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.yellow,
  },
  actionBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  actionText: {
    color: colors.subtext0,
    fontSize: 16,
    fontWeight: '300',
  },
});
