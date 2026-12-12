import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, FlatList, StyleSheet, ActivityIndicator,
} from 'react-native';
import { vibeApi, type RemoteTicket } from '../../services/vibeApi';
import { colors } from '../../theme/colors';

export function TicketsPanel() {
  const [tickets, setTickets] = useState<RemoteTicket[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await vibeApi.listTickets();
    if (res.success && res.result) {
      setTickets(Array.isArray(res.result.tickets) ? res.result.tickets : []);
    } else {
      setError(res.error || 'Failed to load tickets');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    const res = await vibeApi.createTicket({ title: trimmed, description: description.trim() || undefined });
    if (res.success && !res.result?.error) {
      setTitle('');
      setDescription('');
      await load();
    } else {
      setError(res.error || res.result?.error || 'Failed to create ticket');
    }
  };

  const handleToggleDone = async (t: RemoteTicket) => {
    const nextStatus = t.status === 'done' || t.status === 'completed' ? 'open' : 'done';
    await vibeApi.updateTicket(t.id, { status: nextStatus });
    await load();
  };

  const handleExecute = async (id: string) => {
    const res = await vibeApi.executeTicket(id);
    if (!res.success || res.result?.error) {
      setError(res.error || res.result?.error || 'Failed to execute ticket');
    }
  };

  const handleDelete = async (id: string) => {
    await vibeApi.deleteTicket(id);
    await load();
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>📋 TaskTracker ({tickets.length})</Text>
        <TouchableOpacity style={styles.refreshBtn} onPress={load}>
          <Text style={styles.refreshText}>Refresh</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.composer}>
        <TextInput
          value={title}
          onChangeText={setTitle}
          placeholder="New ticket title…"
          placeholderTextColor={colors.overlay0}
          style={styles.input}
        />
        <TextInput
          value={description}
          onChangeText={setDescription}
          placeholder="Optional details…"
          placeholderTextColor={colors.overlay0}
          style={styles.input}
        />
        <TouchableOpacity style={styles.addBtn} onPress={handleCreate}>
          <Text style={styles.addBtnText}>+ Create Ticket</Text>
        </TouchableOpacity>
      </View>

      {error && <Text style={styles.error}>{error}</Text>}
      {loading && <ActivityIndicator size="small" color={colors.mauve} style={{ margin: 8 }} />}

      <FlatList
        data={tickets}
        keyExtractor={(t) => t.id}
        contentContainerStyle={{ padding: 10, gap: 8 }}
        ListEmptyComponent={<Text style={styles.empty}>No tickets in current desktop workspace.</Text>}
        renderItem={({ item }) => (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>{item.title}</Text>
              <Text style={styles.badge}>{item.status}</Text>
            </View>
            {item.description ? <Text style={styles.cardDesc}>{item.description}</Text> : null}
            <View style={styles.actions}>
              <TouchableOpacity style={styles.actionBtn} onPress={() => void handleToggleDone(item)}>
                <Text style={styles.actionText}>
                  {item.status === 'done' || item.status === 'completed' ? 'Reopen' : '✓ Done'}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.actionBtn} onPress={() => void handleExecute(item.id)}>
                <Text style={[styles.actionText, { color: colors.mauve }]}>▶ Run Agent</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.actionBtn} onPress={() => void handleDelete(item.id)}>
                <Text style={[styles.actionText, { color: colors.red }]}>Delete</Text>
              </TouchableOpacity>
            </View>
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
  refreshBtn: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, backgroundColor: colors.surface0 },
  refreshText: { color: colors.blue, fontSize: 11, fontWeight: '600' },
  composer: { padding: 10, gap: 6, backgroundColor: colors.mantle, borderBottomWidth: 1, borderBottomColor: colors.surface0 },
  input: {
    backgroundColor: colors.base, color: colors.text, borderRadius: 6,
    borderWidth: 1, borderColor: colors.surface1, paddingHorizontal: 10, paddingVertical: 6, fontSize: 12,
  },
  addBtn: {
    alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6,
    backgroundColor: colors.mauve,
  },
  addBtnText: { color: colors.crust, fontSize: 12, fontWeight: '700' },
  error: { color: colors.red, fontSize: 11, paddingHorizontal: 12, paddingTop: 6 },
  empty: { color: colors.subtext0, fontSize: 12, textAlign: 'center', marginTop: 24 },
  card: { backgroundColor: colors.mantle, borderRadius: 10, padding: 10, borderWidth: 1, borderColor: colors.surface0, gap: 6 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  cardTitle: { color: colors.text, fontSize: 13, fontWeight: '700', flex: 1 },
  badge: { color: colors.blue, fontSize: 10, textTransform: 'uppercase', fontWeight: '700' },
  cardDesc: { color: colors.subtext0, fontSize: 11 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 2 },
  actionBtn: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: colors.surface0 },
  actionText: { color: colors.text, fontSize: 11, fontWeight: '600' },
});
