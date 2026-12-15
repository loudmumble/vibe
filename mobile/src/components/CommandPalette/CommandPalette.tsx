import React, { useState, useCallback, useRef, useEffect } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, FlatList,
  Modal, StyleSheet, Keyboard, Platform,
} from 'react-native';
import { useEditorStore } from '../../stores/editorStore';
import { colors } from '../../theme/colors';

interface CommandItem {
  id: string;
  icon: string;
  label: string;
  description: string;
  category: 'panel' | 'file' | 'command' | 'context';
  action: () => void;
}

interface CommandPaletteProps {
  visible: boolean;
  onClose: () => void;
  onSwitchTab: (tab: string) => void;
}

/** Simple fuzzy match: all query chars appear in order within target */
function fuzzyMatch(query: string, target: string): boolean {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) qi++;
  }
  return qi === q.length;
}

export function CommandPalette({ visible, onClose, onSwitchTab }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<TextInput>(null);
  const files = useEditorStore((s) => s.files);
  const addFile = useEditorStore((s) => s.addFile);

  // Focus input when modal opens
  useEffect(() => {
    if (visible) {
      setQuery('');
      // Delay focus to allow modal animation
      const timer = setTimeout(() => inputRef.current?.focus(), 200);
      return () => clearTimeout(timer);
    }
  }, [visible]);

  const executeAndClose = useCallback((action: () => void) => {
    Keyboard.dismiss();
    onClose();
    // Small delay so modal closes before navigation
    setTimeout(action, 100);
  }, [onClose]);

  // Build command list
  const commands: CommandItem[] = React.useMemo(() => {
    const items: CommandItem[] = [];

    // Recently opened files
    for (const file of files.slice(-5).reverse()) {
      items.push({
        id: `file-${file.id}`,
        icon: '📄',
        label: file.name,
        description: file.path,
        category: 'file',
        action: () => {
          useEditorStore.getState().setActiveFile(file.id);
          onSwitchTab('editor');
        },
      });
    }

    // Panel navigation
    const panels: { id: string; icon: string; label: string; desc: string; tab: string }[] = [
      { id: 'agent',     icon: '🤖', label: 'Orchestrator Agent', desc: 'Full remote desktop agent + approvals + bg monitor', tab: 'agent' },
      { id: 'editor',    icon: '✏️',  label: 'Editor',            desc: 'Switch to code editor',      tab: 'editor' },
      { id: 'files',     icon: '📁', label: 'File Browser',       desc: 'Browse local & desktop host files', tab: 'files' },
      { id: 'terminal',  icon: '⌨️',  label: 'Terminal',          desc: 'Remote terminal session',    tab: 'terminal' },
      { id: 'workflows', icon: '🧭', label: 'Workflows',          desc: 'Spec-Kit, ICM Architect, Engineering', tab: 'workflows' },
      { id: 'media',     icon: '🎬', label: 'Media Studio',       desc: 'ComfyUI Image & Video generation + Gallery + Colab GPU', tab: 'media' },
      { id: 'tickets',   icon: '📋', label: 'TaskTracker',        desc: 'Desktop tickets CRUD & execution', tab: 'tickets' },
      { id: 'memory',    icon: '🧠', label: 'Persistent Memory',  desc: 'OpenBrain memories & compile', tab: 'memory' },
      { id: 'hub',       icon: '🔬', label: 'Remote Hub',         desc: 'AutoResearch, Code Auditor, Benchmarks', tab: 'hub' },
      { id: 'ai',        icon: '💬', label: 'Quick AI Chat',      desc: 'Open lightweight AI chat',   tab: 'ai' },
      { id: 'git',       icon: '⎇',  label: 'Git',                desc: 'Version control',            tab: 'git' },
      { id: 'search',    icon: '🔎', label: 'Search',             desc: 'Search across files',        tab: 'search' },
      { id: 'processes', icon: '📊', label: 'Processes',          desc: 'Remote process manager',      tab: 'processes' },
      { id: 'security',  icon: '🔐', label: 'Security Tools',     desc: 'CTF, JWT, encoding, hashing', tab: 'security' },
      { id: 'network',   icon: '🌐', label: 'Network',            desc: 'Ping, port scan, headers',    tab: 'network' },
      { id: 'exploit',   icon: '💣', label: 'Exploits',           desc: 'Payload generator templates', tab: 'exploit' },
      { id: 'settings',  icon: '⚙️',  label: 'Settings',          desc: 'App, connection & desktop remote settings', tab: 'settings' },
    ];

    for (const p of panels) {
      items.push({
        id: `panel-${p.id}`,
        icon: p.icon,
        label: p.label,
        description: p.desc,
        category: 'panel',
        action: () => onSwitchTab(p.tab),
      });
    }

    // Quick commands
    items.push({
      id: 'cmd-newfile',
      icon: '📝',
      label: 'New File',
      description: 'Create a new empty file',
      category: 'command',
      action: () => {
        addFile({ name: 'untitled', path: '', content: '', language: 'plaintext', isModified: false });
        onSwitchTab('editor');
      },
    });
    items.push({
      id: 'cmd-clear-chat',
      icon: '🧹',
      label: 'Clear AI Chat',
      description: 'Clear all messages in AI panel',
      category: 'command',
      action: () => {
        // aiStore clearMessages will be wired when available
        onSwitchTab('ai');
      },
    });

    // Context-aware: if editing a Python file, suggest terminal
    const active = useEditorStore.getState().getActiveFile();
    if (active) {
      const lang = active.language.toLowerCase();
      if (lang === 'python' || active.name.endsWith('.py')) {
        items.push({
          id: 'ctx-run-python',
          icon: '🐍',
          label: 'Run Python Script',
          description: 'Execute current file in terminal',
          category: 'context',
          action: () => onSwitchTab('terminal'),
        });
      }
      if (lang === 'shell' || active.name.endsWith('.sh')) {
        items.push({
          id: 'ctx-run-shell',
          icon: '🖥️',
          label: 'Run Shell Script',
          description: 'Execute in terminal',
          category: 'context',
          action: () => onSwitchTab('terminal'),
        });
      }
      items.push({
        id: 'ctx-ai-explain',
        icon: '🤖',
        label: 'Explain Current File',
        description: 'Ask AI to explain this code',
        category: 'context',
        action: () => onSwitchTab('ai'),
      });
    }

    return items;
  }, [files, addFile, onSwitchTab]);

  const filtered = query.trim()
    ? commands.filter(c => fuzzyMatch(query, c.label) || fuzzyMatch(query, c.description))
    : commands;

  const categoryLabel = (cat: CommandItem['category']): string => {
    switch (cat) {
      case 'file': return 'Recent';
      case 'panel': return 'Panel';
      case 'command': return 'Cmd';
      case 'context': return 'AI';
    }
  };

  const categoryColor = (cat: CommandItem['category']): string => {
    switch (cat) {
      case 'file': return colors.green;
      case 'panel': return colors.blue;
      case 'command': return colors.peach;
      case 'context': return colors.mauve;
    }
  };

  const renderItem = ({ item }: { item: CommandItem }) => (
    <TouchableOpacity
      style={styles.commandRow}
      onPress={() => executeAndClose(item.action)}
      activeOpacity={0.7}
    >
      <Text style={styles.commandIcon}>{item.icon}</Text>
      <View style={styles.commandContent}>
        <Text style={styles.commandLabel} numberOfLines={1}>{item.label}</Text>
        <Text style={styles.commandDesc} numberOfLines={1}>{item.description}</Text>
      </View>
      <View style={[styles.categoryBadge, { backgroundColor: categoryColor(item.category) + '22' }]}>
        <Text style={[styles.categoryText, { color: categoryColor(item.category) }]}>
          {categoryLabel(item.category)}
        </Text>
      </View>
    </TouchableOpacity>
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <TouchableOpacity
        style={styles.backdrop}
        activeOpacity={1}
        onPress={onClose}
      >
        <View style={styles.paletteContainer} onStartShouldSetResponder={() => true}>
          {/* Search input */}
          <View style={styles.searchBar}>
            <Text style={styles.searchIcon}>🔎</Text>
            <TextInput
              ref={inputRef}
              style={styles.searchInput}
              value={query}
              onChangeText={setQuery}
              placeholder="Search panels, files, commands..."
              placeholderTextColor={colors.overlay0}
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="go"
            />
            <TouchableOpacity onPress={onClose} style={styles.escButton}>
              <Text style={styles.escText}>ESC</Text>
            </TouchableOpacity>
          </View>

          {/* Results */}
          <FlatList
            data={filtered}
            keyExtractor={(item) => item.id}
            renderItem={renderItem}
            style={styles.resultsList}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={
              <View style={styles.emptyContainer}>
                <Text style={styles.emptyText}>No results found</Text>
              </View>
            }
          />

          {/* Footer */}
          <View style={styles.footer}>
            <Text style={styles.footerText}>
              {filtered.length} result{filtered.length !== 1 ? 's' : ''}
            </Text>
            <Text style={styles.footerText}>Tap to select</Text>
          </View>
        </View>
      </TouchableOpacity>
    </Modal>
  );
}

/** FAB button that triggers the Command Palette */
export function CommandPaletteFAB({ onPress }: { onPress: () => void }) {
  return (
    <TouchableOpacity style={styles.fab} onPress={onPress} activeOpacity={0.8}>
      <Text style={styles.fabIcon}>⚡</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-start',
    paddingTop: 60,
    paddingHorizontal: 12,
  },
  paletteContainer: {
    backgroundColor: colors.crust,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.surface1,
    maxHeight: '70%',
    overflow: 'hidden',
    elevation: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
  },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
    gap: 8,
  },
  searchIcon: {
    fontSize: 14,
  },
  searchInput: {
    flex: 1,
    color: colors.text,
    fontSize: 14,
    paddingVertical: Platform.OS === 'ios' ? 4 : 2,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  escButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    backgroundColor: colors.surface0,
    borderRadius: 4,
  },
  escText: {
    color: colors.subtext0,
    fontSize: 10,
    fontWeight: '700',
  },
  resultsList: {
    maxHeight: 360,
  },
  commandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.surface0,
  },
  commandIcon: {
    fontSize: 16,
    width: 24,
    textAlign: 'center',
  },
  commandContent: {
    flex: 1,
    gap: 2,
  },
  commandLabel: {
    color: colors.text,
    fontSize: 13,
    fontWeight: '500',
  },
  commandDesc: {
    color: colors.subtext0,
    fontSize: 11,
  },
  categoryBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  categoryText: {
    fontSize: 9,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  emptyContainer: {
    paddingVertical: 32,
    alignItems: 'center',
  },
  emptyText: {
    color: colors.subtext0,
    fontSize: 13,
  },
  footer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderTopWidth: 1,
    borderTopColor: colors.surface0,
  },
  footerText: {
    color: colors.overlay0,
    fontSize: 10,
  },
  // FAB
  fab: {
    position: 'absolute',
    bottom: 70,
    right: 16,
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: colors.mauve,
    justifyContent: 'center',
    alignItems: 'center',
    elevation: 6,
    shadowColor: colors.mauve,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.4,
    shadowRadius: 4,
    zIndex: 100,
  },
  fabIcon: {
    fontSize: 20,
  },
});
