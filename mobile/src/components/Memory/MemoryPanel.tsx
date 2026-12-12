import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, FlatList, StyleSheet, ActivityIndicator,
} from 'react-native';
import { vibeApi, type RemoteMemoryEntry } from '../../services/vibeApi';
import { colors } from '../../theme/colors';

const CATEGORIES = ['decision', 'fact', 'preference', 'pattern'] as const;

export function MemoryPanel() {
  const [memories, setMemories] = useState<RemoteMemoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [category, setCategory] = useState<typeof CATEGORIES[number]>('fact');
  const [content, setContent] = useState('');
  const [pinned, setPinned] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await vibeApi.listMemories();
    if (res.success && res.result) {
      setMemories(Array.isArray(res.result.memories) ? res.result.memories : []);
    } else {
      setStatus(res.error || 'Failed to load memories');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleAdd = async () => {
    const trimmed = content.trim();
    if (!trimmed) return;
    const res = await vibeApi.addMemory({ category, content: trimmed, pinned });
    if (res.success && !res.result?.error) {
      setContent('');
      setPinned(false);
      setStatus('Memory saved.');
      await load();
    } else {
      setStatus(res.error || res.result?.error || 'Failed to add memory');
    }
  };

  const handleCompile = async () => {
    setStatus('Compiling OpenBrain wiki…');
    const res = await vibeApi.compileBrain();
    setStatus(res.success && res.result?.success ? 'OpenBrain compiled successfully.' : (res.error || res.result?.error || 'Compile failed'));
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>🧠 Persistent Memory ({memories.length})</Text>
        <TouchableOpacity style={styles.compileBtn} onPress={handleCompile}>
          <Text style={styles.compileText}>Compile Brain</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.composer}>
        <View style={styles.catRow}>
          {CATEGORIES.map((c) => (
            <TouchableOpacity
              key={c}
              style={[styles.catChip, category === c && styles.catChipActive]}
              onPress={() => setCategory(c)}
            >
              <Text style={[styles.catText, category === c && { color: colors.mauve }]}>{c}</Text>
            </TouchableOpacity>
          ))}
          <TouchableOpacity
            style={[styles.catChip, pinned && styles.catChipActive]}
            onPress={() => setPinned((p) => !p)}
          >
            <Text style={[styles.catText, pinned && { color: colors.yellow }]}>{pinned ? '📌 Pinned' : 'Pin'}</Text>
          </TouchableOpacity>
        </View>
        <TextInput
          value={content}
          onChangeText={setContent}
          placeholder="Add persistent workspace memory…"
          placeholderTextColor={colors.overlay0}
          multiline
          style={styles.input}
        />
        <TouchableOpacity style={styles.addBtn} onPress={handleAdd}>
          <Text style={styles.addBtnText}>+ Save Memory</Text>
        </TouchableOpacity>
      </View>

      {status && <Text style={styles.status}>{status}</Text>}
      {loading && <ActivityIndicator size="small" color={colors.mauve} style={{ margin: 8 }} />}

      <FlatList
        data={memories}
        keyExtractor={(m) => m.id}
        contentContainerStyle={{ padding: 10, gap: 8 }}
        ListEmptyComponent={<Text style={styles.empty}>No memories stored for this project yet.</Text>}
        renderItem={({ item }) => (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.badge}>
                {item.pinned ? '📌 ' : ''}{item.category}
              </Text>
              <TouchableOpacity
                onPress={async () => {
                  await vibeApi.deleteMemory(item.id);
                  await load();
                }}
              >
                <Text style={{ color: colors.red, fontSize: 11 }}>Delete</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.cardText}>{item.content}</Text>
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.base },
  header: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    padding: 12, backgroundColor: colors.mantle, borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  title: { color: colors.text, fontSize: 14, fontWeight: '700' },
  compileBtn: {
    paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6,
    backgroundColor: 'rgba(137,180,250,0.16)', borderWidth: 1, borderColor: colors.blue,
  },
  compileText: { color: colors.blue, fontSize: 11, fontWeight: '700' },
  composer: { padding: 10, gap: 8, backgroundColor: colors.mantle, borderBottomWidth: 1, borderBottomColor: colors.surface0 },
  catRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  catChip: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.surface1 },
  catChipActive: { borderColor: colors.mauve },
  catText: { color: colors.subtext1, fontSize: 11, fontWeight: '600' },
  input: {
    backgroundColor: colors.base, color: colors.text, borderRadius: 6,
    borderWidth: 1, borderColor: colors.surface1, padding: 8, fontSize: 12, minHeight: 48,
  },
  addBtn: { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6, backgroundColor: colors.mauve },
  addBtnText: { color: colors.crust, fontSize: 12, fontWeight: '700' },
  status: { color: colors.blue, fontSize: 11, paddingHorizontal: 12, paddingTop: 6 },
  empty: { color: colors.subtext0, fontSize: 12, textAlign: 'center', marginTop: 24 },
  card: { backgroundColor: colors.mantle, borderRadius: 10, padding: 10, borderWidth: 1, borderColor: colors.surface0, gap: 4 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  badge: { color: colors.mauve, fontSize: 11, fontWeight: '700', textTransform: 'uppercase' },
  cardText: { color: colors.text, fontSize: 12, lineHeight: 18 },
});
