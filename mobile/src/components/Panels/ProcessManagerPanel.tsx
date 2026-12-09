import React, { useState, useCallback, useEffect } from 'react';
import {
  View, Text, TouchableOpacity, FlatList,
  StyleSheet, ActivityIndicator, Platform,
} from 'react-native';
import { apiFetch } from '../../services/transport';
import { useConnectionStore } from '../../stores/connectionStore';
import { colors } from '../../theme/colors';

export interface ProcessInfo {
  pid: number;
  name: string;
  cpu: number;
  mem: number;
  user: string;
  command: string;
}

export async function remoteProcessAPI(
  action: string,
  pid?: number,
): Promise<{ success: boolean; data?: unknown; error?: string }> {
  try {
    const res = await apiFetch(`/api/processes/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: pid !== undefined ? JSON.stringify({ pid }) : undefined,
    });
    const body = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      data?: unknown;
      error?: string;
    };
    if (!res.ok) return { success: false, error: body.error || `HTTP ${res.status}` };
    if (body.success === false) {
      return { success: false, error: body.error || `Process ${action} failed` };
    }
    return { success: true, data: body.data };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

type SortKey = 'cpu' | 'mem' | 'pid' | 'name';

export function ProcessManagerPanel() {
  const { host, apiPort } = useConnectionStore((s) => s.connection);
  const [processes, setProcesses] = useState<ProcessInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('cpu');
  const [message, setMessage] = useState('');


  const showMsg = (m: string) => {
    setMessage(m);
    setTimeout(() => setMessage(''), 3000);
  };

  const loadProcesses = useCallback(async () => {
    setLoading(true);
    setError('');
    const result = await remoteProcessAPI('list');
    if (result.success && Array.isArray(result.data)) {
      setProcesses(result.data as ProcessInfo[]);
    } else {
      setError(result.error || 'Failed to load processes');
    }
    setLoading(false);
  }, [host, apiPort]);

  useEffect(() => {
    loadProcesses();
    const interval = setInterval(loadProcesses, 10_000);
    return () => clearInterval(interval);
  }, [loadProcesses]);

  const killProcess = async (pid: number, name: string) => {
    const result = await remoteProcessAPI('kill', pid);
    if (result.success) {
      showMsg(`Killed ${name} (PID ${pid})`);
      loadProcesses();
    } else {
      setError(result.error || 'Failed to kill process');
    }
  };

  const sorted = [...processes].sort((a, b) => {
    switch (sortBy) {
      case 'cpu': return b.cpu - a.cpu;
      case 'mem': return b.mem - a.mem;
      case 'pid': return a.pid - b.pid;
      case 'name': return a.name.localeCompare(b.name);
    }
  });

  const renderProcess = ({ item }: { item: ProcessInfo }) => (
    <TouchableOpacity
      style={styles.processRow}
      onLongPress={() => killProcess(item.pid, item.name)}
    >
      <Text style={styles.pid}>{item.pid}</Text>
      <Text style={styles.processName} numberOfLines={1}>{item.name}</Text>
      <Text style={[styles.cpu, item.cpu > 50 && { color: colors.red }]}>
        {item.cpu.toFixed(1)}%
      </Text>
      <Text style={[styles.mem, item.mem > 50 && { color: colors.peach }]}>
        {item.mem.toFixed(1)}%
      </Text>
    </TouchableOpacity>
  );

  const SortButton = ({ label, sortKey }: { label: string; sortKey: SortKey }) => (
    <TouchableOpacity
      style={[styles.sortBtn, sortBy === sortKey && styles.sortBtnActive]}
      onPress={() => setSortBy(sortKey)}
    >
      <Text style={[styles.sortText, sortBy === sortKey && styles.sortTextActive]}>{label}</Text>
    </TouchableOpacity>
  );

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Processes</Text>
        <Text style={styles.headerCount}>{processes.length}</Text>
        <TouchableOpacity onPress={loadProcesses} style={styles.refreshBtn}>
          <Text style={styles.refreshText}>{'↻'}</Text>
        </TouchableOpacity>
      </View>

      {/* Sort bar */}
      <View style={styles.sortBar}>
        <SortButton label="CPU" sortKey="cpu" />
        <SortButton label="MEM" sortKey="mem" />
        <SortButton label="PID" sortKey="pid" />
        <SortButton label="Name" sortKey="name" />
      </View>

      {error ? (
        <View style={styles.errorBar}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}
      {message ? (
        <View style={styles.messageBar}>
          <Text style={styles.messageText}>{message}</Text>
        </View>
      ) : null}

      {/* Column headers */}
      <View style={styles.columnHeader}>
        <Text style={[styles.colLabel, { width: 48 }]}>PID</Text>
        <Text style={[styles.colLabel, { flex: 1 }]}>NAME</Text>
        <Text style={[styles.colLabel, { width: 52 }]}>CPU</Text>
        <Text style={[styles.colLabel, { width: 52 }]}>MEM</Text>
      </View>

      {loading && processes.length === 0 ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator color={colors.mauve} />
        </View>
      ) : (
        <FlatList
          data={sorted}
          keyExtractor={(item) => `${item.pid}`}
          renderItem={renderProcess}
          style={{ flex: 1 }}
        />
      )}

      <View style={styles.footer}>
        <Text style={styles.footerText}>Long-press to kill a process</Text>
        <Text style={styles.footerText}>
          {host}:{apiPort}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.mantle },
  header: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 12, paddingVertical: 8,
    borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  headerTitle: { color: colors.text, fontWeight: '700', fontSize: 14, flex: 1 },
  headerCount: {
    color: colors.overlay0, fontSize: 11,
    backgroundColor: colors.surface0, paddingHorizontal: 6, paddingVertical: 2,
    borderRadius: 8, overflow: 'hidden',
  },
  refreshBtn: { padding: 4 },
  refreshText: { color: colors.subtext0, fontSize: 16 },
  sortBar: {
    flexDirection: 'row', gap: 4, paddingHorizontal: 8, paddingVertical: 6,
    borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  sortBtn: {
    paddingHorizontal: 10, paddingVertical: 4,
    backgroundColor: colors.surface0, borderRadius: 4,
  },
  sortBtnActive: { backgroundColor: colors.mauve },
  sortText: { color: colors.subtext0, fontSize: 11, fontWeight: '600' },
  sortTextActive: { color: colors.crust },
  columnHeader: {
    flexDirection: 'row', paddingHorizontal: 12, paddingVertical: 4,
    backgroundColor: colors.crust, borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  colLabel: {
    color: colors.overlay0, fontSize: 9, fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 1,
  },
  processRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 12, paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0,
  },
  pid: {
    color: colors.overlay0, fontSize: 11, width: 48,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  processName: {
    flex: 1, color: colors.text, fontSize: 12,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  cpu: {
    color: colors.green, fontSize: 11, width: 52, textAlign: 'right',
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  mem: {
    color: colors.blue, fontSize: 11, width: 52, textAlign: 'right',
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  errorBar: {
    paddingHorizontal: 12, paddingVertical: 6,
    backgroundColor: colors.red + '22',
  },
  errorText: { color: colors.red, fontSize: 11 },
  messageBar: {
    paddingHorizontal: 12, paddingVertical: 6,
    backgroundColor: colors.green + '22',
  },
  messageText: { color: colors.green, fontSize: 11 },
  loadingContainer: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  footer: {
    flexDirection: 'row', justifyContent: 'space-between',
    paddingHorizontal: 12, paddingVertical: 6,
    borderTopWidth: 1, borderTopColor: colors.surface0,
  },
  footerText: { color: colors.overlay0, fontSize: 10 },
});
