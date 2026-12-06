import React, { useState, useCallback, useEffect } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, FlatList, ScrollView,
  StyleSheet, ActivityIndicator, Platform,
} from 'react-native';
import { useTerminalStore } from '../../stores/terminalStore';
import { apiFetch } from '../../services/transport';
import { colors } from '../../theme/colors';

interface FileStatus {
  status: string;
  path: string;
  staged: boolean;
}

interface LogEntry {
  hash: string;
  message: string;
}

type GitTab = 'status' | 'diff' | 'log';

/**
 * Execute a git command on the remote desktop via HTTP API.
 * Expects the desktop Vibe to expose a /api/git endpoint.
 * Falls back to showing connection instructions if unavailable.
 */
async function remoteGit(
  command: string,
  cwd: string,
): Promise<{ success: boolean; output: string; error?: string }> {
  try {
    const res = await apiFetch('/api/git', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command, cwd }),
    });
    if (!res.ok) {
      return { success: false, output: '', error: `HTTP ${res.status}` };
    }
    return await res.json();
  } catch (err) {
    return {
      success: false,
      output: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const STATUS_ICONS: Record<string, { icon: string; color: string }> = {
  'M': { icon: 'M', color: colors.yellow },
  'A': { icon: 'A', color: colors.green },
  'D': { icon: 'D', color: colors.red },
  'R': { icon: 'R', color: colors.blue },
  '?': { icon: '?', color: colors.overlay0 },
  'U': { icon: 'U', color: colors.peach },
};

export function GitPanel() {
  const { connection } = useTerminalStore();
  const [tab, setTab] = useState<GitTab>('status');
  const [cwd, setCwd] = useState('/home/user');
  const [cwdInput, setCwdInput] = useState('/home/user');
  const [files, setFiles] = useState<FileStatus[]>([]);
  const [branch, setBranch] = useState('');
  const [diff, setDiff] = useState('');
  const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
  const [commitMsg, setCommitMsg] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  // Git API shares the same host as terminal, different port

  const showMsg = (m: string) => {
    setMessage(m);
    setTimeout(() => setMessage(''), 3000);
  };

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    const result = await remoteGit('status --porcelain -b', cwd);
    if (!result.success) {
      setError(result.error || 'Failed to connect');
      setLoading(false);
      return;
    }

    const lines = result.output.split('\n').filter(Boolean);
    const parsed: FileStatus[] = [];

    for (const line of lines) {
      // First line is branch info: ## branch...tracking
      if (line.startsWith('## ')) {
        const branchMatch = line.match(/^## ([^\s.]+)/);
        if (branchMatch) setBranch(branchMatch[1]);
        continue;
      }
      const xy = line.slice(0, 2);
      const path = line.slice(3).trim();
      const x = xy[0];
      const y = xy[1];
      if (x !== ' ' && x !== '?') parsed.push({ status: x, path, staged: true });
      if (y !== ' ' && y !== '?') parsed.push({ status: y === '?' ? '?' : y, path, staged: false });
      if (x === '?' && y === '?') parsed.push({ status: '?', path, staged: false });
    }

    setFiles(parsed);
    setLoading(false);
  }, [cwd]);

  const loadDiff = useCallback(async () => {
    setLoading(true);
    const [unstaged, staged] = await Promise.all([
      remoteGit('diff', cwd),
      remoteGit('diff --cached', cwd),
    ]);
    const combined = [
      staged.output ? `=== STAGED ===\n${staged.output}` : '',
      unstaged.output ? `=== UNSTAGED ===\n${unstaged.output}` : '',
    ].filter(Boolean).join('\n\n') || '(no changes)';
    setDiff(combined);
    setLoading(false);
  }, [cwd]);

  const loadLog = useCallback(async () => {
    setLoading(true);
    const result = await remoteGit('log --oneline -30', cwd);
    if (result.success && result.output) {
      const entries = result.output.split('\n').filter(Boolean).map(line => ({
        hash: line.slice(0, 7),
        message: line.slice(8),
      }));
      setLogEntries(entries);
    }
    setLoading(false);
  }, [cwd]);

  useEffect(() => {
    if (tab === 'status') loadStatus();
    else if (tab === 'diff') loadDiff();
    else if (tab === 'log') loadLog();
  }, [tab, cwd, loadStatus, loadDiff, loadLog]);

  const stageFile = async (path: string) => {
    const result = await remoteGit(`add ${path}`, cwd);
    if (result.success) {
      showMsg(`Staged ${path}`);
      loadStatus();
    }
  };

  const unstageFile = async (path: string) => {
    const result = await remoteGit(`reset HEAD ${path}`, cwd);
    if (result.success) {
      showMsg(`Unstaged ${path}`);
      loadStatus();
    }
  };

  const commit = async () => {
    if (!commitMsg.trim()) return;
    const result = await remoteGit(`commit -m "${commitMsg.replace(/"/g, '\\"')}"`, cwd);
    if (result.success) {
      showMsg('Committed!');
      setCommitMsg('');
      loadStatus();
    } else {
      setError(result.error || 'Commit failed');
    }
  };

  const renderFileStatus = ({ item }: { item: FileStatus }) => {
    const statusInfo = STATUS_ICONS[item.status] || { icon: item.status, color: colors.overlay0 };
    return (
      <TouchableOpacity
        style={styles.fileRow}
        onPress={() => item.staged ? unstageFile(item.path) : stageFile(item.path)}
      >
        <Text style={[styles.statusBadge, { color: statusInfo.color }]}>{statusInfo.icon}</Text>
        <Text style={styles.filePath} numberOfLines={1}>{item.path}</Text>
        <Text style={styles.stageBadge}>{item.staged ? 'staged' : 'unstaged'}</Text>
      </TouchableOpacity>
    );
  };

  const renderLogEntry = ({ item }: { item: LogEntry }) => (
    <View style={styles.logRow}>
      <Text style={styles.logHash}>{item.hash}</Text>
      <Text style={styles.logMessage} numberOfLines={1}>{item.message}</Text>
    </View>
  );

  const stagedFiles = files.filter(f => f.staged);
  const unstagedFiles = files.filter(f => !f.staged);

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.headerIcon}>⎇</Text>
        <Text style={styles.headerTitle}>Git</Text>
        {branch ? <Text style={styles.branchBadge}>{branch}</Text> : null}
      </View>

      {/* CWD input */}
      <View style={styles.cwdBar}>
        <TextInput
          style={styles.cwdInput}
          value={cwdInput}
          onChangeText={setCwdInput}
          onSubmitEditing={() => setCwd(cwdInput.trim())}
          placeholder="Working directory..."
          placeholderTextColor={colors.overlay0}
          autoCorrect={false}
          autoCapitalize="none"
        />
      </View>

      {/* Tabs */}
      <View style={styles.tabBar}>
        {(['status', 'diff', 'log'] as GitTab[]).map(t => (
          <TouchableOpacity
            key={t}
            style={[styles.tab, tab === t && styles.tabActive]}
            onPress={() => setTab(t)}
          >
            <Text style={[styles.tabText, tab === t && styles.tabTextActive]}>
              {t.charAt(0).toUpperCase() + t.slice(1)}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* Messages */}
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

      {/* Content */}
      {loading ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator color={colors.mauve} />
        </View>
      ) : tab === 'status' ? (
        <View style={{ flex: 1 }}>
          {/* Commit area */}
          {stagedFiles.length > 0 && (
            <View style={styles.commitArea}>
              <TextInput
                style={styles.commitInput}
                value={commitMsg}
                onChangeText={setCommitMsg}
                placeholder="Commit message..."
                placeholderTextColor={colors.overlay0}
                autoCorrect={false}
              />
              <TouchableOpacity style={styles.commitBtn} onPress={commit}>
                <Text style={styles.commitBtnText}>Commit</Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Staged files */}
          {stagedFiles.length > 0 && (
            <View>
              <Text style={styles.sectionLabel}>STAGED ({stagedFiles.length})</Text>
              <FlatList
                data={stagedFiles}
                keyExtractor={(item, idx) => `s-${item.path}-${idx}`}
                renderItem={renderFileStatus}
                scrollEnabled={false}
              />
            </View>
          )}

          {/* Unstaged files */}
          <Text style={styles.sectionLabel}>
            {unstagedFiles.length > 0 ? `CHANGES (${unstagedFiles.length})` : 'WORKING TREE CLEAN'}
          </Text>
          <FlatList
            data={unstagedFiles}
            keyExtractor={(item, idx) => `u-${item.path}-${idx}`}
            renderItem={renderFileStatus}
            style={{ flex: 1 }}
          />
        </View>
      ) : tab === 'diff' ? (
        <ScrollView style={styles.diffScroll}>
          <Text style={styles.diffText}>{diff}</Text>
        </ScrollView>
      ) : (
        <FlatList
          data={logEntries}
          keyExtractor={(item, idx) => `${item.hash}-${idx}`}
          renderItem={renderLogEntry}
          style={{ flex: 1 }}
        />
      )}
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
  headerIcon: { fontSize: 16, color: colors.text },
  headerTitle: { color: colors.text, fontWeight: '700', fontSize: 14 },
  branchBadge: {
    color: colors.green, fontSize: 11, fontWeight: '600',
    backgroundColor: colors.surface0, paddingHorizontal: 6, paddingVertical: 2,
    borderRadius: 4, overflow: 'hidden', marginLeft: 'auto',
  },
  cwdBar: {
    paddingHorizontal: 8, paddingVertical: 4,
    borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  cwdInput: {
    color: colors.text, fontSize: 12, paddingHorizontal: 8, paddingVertical: 4,
    backgroundColor: colors.surface0, borderRadius: 4,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  tabBar: {
    flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  tab: {
    flex: 1, paddingVertical: 8, alignItems: 'center',
  },
  tabActive: {
    borderBottomWidth: 2, borderBottomColor: colors.mauve,
  },
  tabText: { color: colors.overlay0, fontSize: 12, fontWeight: '600' },
  tabTextActive: { color: colors.mauve },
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
  commitArea: {
    flexDirection: 'row', gap: 6, paddingHorizontal: 8, paddingVertical: 6,
    borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  commitInput: {
    flex: 1, color: colors.text, fontSize: 12, paddingHorizontal: 8, paddingVertical: 4,
    backgroundColor: colors.surface0, borderRadius: 4,
  },
  commitBtn: {
    paddingHorizontal: 12, paddingVertical: 6, backgroundColor: colors.green, borderRadius: 4,
  },
  commitBtnText: { color: colors.crust, fontSize: 12, fontWeight: '700' },
  sectionLabel: {
    color: colors.overlay0, fontSize: 10, fontWeight: '700', letterSpacing: 1,
    paddingHorizontal: 12, paddingVertical: 6, backgroundColor: colors.crust,
  },
  fileRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 12, paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0,
  },
  statusBadge: {
    fontSize: 12, fontWeight: '700', width: 16, textAlign: 'center',
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  filePath: {
    flex: 1, color: colors.text, fontSize: 12,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  stageBadge: {
    color: colors.overlay0, fontSize: 9, fontWeight: '600',
    backgroundColor: colors.surface0, paddingHorizontal: 6, paddingVertical: 2,
    borderRadius: 4, overflow: 'hidden', textTransform: 'uppercase',
  },
  diffScroll: { flex: 1, padding: 12 },
  diffText: {
    color: colors.text, fontSize: 11,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    lineHeight: 16,
  },
  logRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 12, paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0,
  },
  logHash: {
    color: colors.yellow, fontSize: 11, fontWeight: '600',
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    width: 56,
  },
  logMessage: { flex: 1, color: colors.text, fontSize: 12 },
});
