import React from 'react';
import { View, Text, TouchableOpacity, ScrollView, StatusBar, StyleSheet, AppState } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { TabBar } from './src/components/TabBar/TabBar';
import { CodeEditor } from './src/components/Editor/CodeEditor';
import { AIPanel } from './src/components/AI/AIPanel';
import { FileBrowser } from './src/components/Sidebar/FileBrowser';
import { CommandPalette, CommandPaletteFAB } from './src/components/CommandPalette/CommandPalette';
import { RemoteTerminal } from './src/components/Terminal/RemoteTerminal';
import { SearchPanel } from './src/components/Search/SearchPanel';
import { GitPanel } from './src/components/Git/GitPanel';
import { SecurityToolsPanel } from './src/components/Panels/SecurityToolsPanel';
import { AgentPanel } from './src/components/Agent/AgentPanel';
import { ProcessManagerPanel } from './src/components/Panels/ProcessManagerPanel';
import { NetworkAnalyzerPanel } from './src/components/Panels/NetworkAnalyzerPanel';
import { ExploitGeneratorPanel } from './src/components/Panels/ExploitGeneratorPanel';
import { FleetPanel } from './src/components/Fleet/FleetPanel';
import { WorkflowsPanel } from './src/components/Workflows/WorkflowsPanel';
import { TicketsPanel } from './src/components/Tickets/TicketsPanel';
import { MemoryPanel } from './src/components/Memory/MemoryPanel';
import { RemoteHubPanel } from './src/components/Remote/RemoteHubPanel';
import { RemoteSettingsPanel } from './src/components/Settings/RemoteSettingsPanel';
import { MediaStudioPanel } from './src/components/Media/MediaStudioPanel';
import { OfflineGuard } from './src/components/Common/OfflineGuard';
import { ErrorBoundary } from './src/components/Common/ErrorBoundary';
import { useNetworkStatus } from './src/hooks/useNetworkStatus';
import { useShareIntent } from './src/hooks/useShareIntent';
import { useEditorStore } from './src/stores/editorStore';
import { useAIStore } from './src/stores/aiStore';
import { useConnectionStore } from './src/stores/connectionStore';
import { ConnectionSettings } from './src/components/Settings/ConnectionSettings';
import { hydrateIdentity, isIdentityExpired, getToken } from './src/services/identity';
import { registerForPush, notify } from './src/services/notifications';
import { colors } from './src/theme/colors';

type BottomTab = 'editor' | 'agent' | 'files' | 'terminal' | 'settings';

const BOTTOM_TABS: { id: BottomTab; icon: string; label: string }[] = [
  { id: 'files',    icon: '📁', label: 'Files' },
  { id: 'editor',   icon: '✏️',  label: 'Editor' },
  { id: 'agent',    icon: '🤖', label: 'Agent' },
  { id: 'terminal', icon: '⌨️',  label: 'Terminal' },
  { id: 'settings', icon: '⚙️',  label: 'Settings' },
];

function EditorView() {
  const hasActiveFile = useEditorStore((s) => s.files.some((f) => f.id === s.activeFileId));

  if (!hasActiveFile) {
    return (
      <View style={styles.emptyEditor}>
        <Text style={styles.vibeTitle}>Vibe Mobile</Text>
        <Text style={styles.vibeSubtitle}>Full-Parity Remote Companion IDE</Text>
        <Text style={styles.vibeHint}>Open a local or host file, or tap Agent / Command Palette (⌘)</Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      <TabBar />
      <CodeEditor />
    </View>
  );
}

function SettingsView() {
  const fontSize = useEditorStore((s) => s.fontSize);
  const setFontSize = useEditorStore((s) => s.setFontSize);
  const wordWrap = useEditorStore((s) => s.wordWrap);
  const setWordWrap = useEditorStore((s) => s.setWordWrap);
  const aiStore = useAIStore();
  const conn = useConnectionStore((s) => s.connection);

  return (
    <ScrollView style={styles.settingsContainer}>
      <View style={styles.settingsHeader}>
        <Text style={styles.settingsTitle}>Settings</Text>
      </View>
      <View style={styles.settingsSection}>
        <Text style={styles.sectionLabel}>EDITOR</Text>
        <View style={styles.settingRow}>
          <Text style={styles.settingLabel}>Font Size</Text>
          <View style={styles.stepper}>
            <TouchableOpacity onPress={() => setFontSize(Math.max(10, fontSize - 1))} style={styles.stepperBtn}>
              <Text style={styles.stepperText}>-</Text>
            </TouchableOpacity>
            <Text style={styles.stepperValue}>{fontSize}</Text>
            <TouchableOpacity onPress={() => setFontSize(Math.min(24, fontSize + 1))} style={styles.stepperBtn}>
              <Text style={styles.stepperText}>+</Text>
            </TouchableOpacity>
          </View>
        </View>
        <TouchableOpacity style={styles.settingRow} onPress={() => setWordWrap(!wordWrap)}>
          <Text style={styles.settingLabel}>Word Wrap</Text>
          <Text style={[styles.toggle, wordWrap && styles.toggleOn]}>{wordWrap ? 'ON' : 'OFF'}</Text>
        </TouchableOpacity>
      </View>

      <ConnectionSettings />

      <RemoteSettingsPanel />

      <View style={styles.settingsSection}>
        <Text style={styles.sectionLabel}>AI CONNECTION</Text>
        <View style={styles.settingRow}>
          <Text style={styles.settingLabel}>Provider</Text>
          <Text style={styles.settingValue}>{aiStore.provider}</Text>
        </View>
        <View style={styles.settingRow}>
          <Text style={styles.settingLabel}>Model</Text>
          <Text style={styles.settingValue}>{aiStore.model}</Text>
        </View>
        <View style={styles.settingRow}>
          <Text style={styles.settingLabel}>Desktop Bridge</Text>
          <Text style={styles.settingValue}>{conn.host}:{conn.apiPort}</Text>
        </View>
      </View>
    </ScrollView>
  );
}

// Overlay panels accessible via Command Palette
type OverlayPanel =
  | 'ai'
  | 'search'
  | 'git'
  | 'security'
  | 'workflows'
  | 'media'
  | 'tickets'
  | 'memory'
  | 'hub'
  | 'processes'
  | 'network'
  | 'exploit'
  | 'fleet'
  | null;

const OVERLAY_SET = new Set<string>([
  'ai', 'search', 'git', 'security', 'workflows', 'media', 'tickets', 'memory', 'hub',
  'processes', 'network', 'exploit', 'fleet',
]);

export default function App() {
  const [activeTab, setActiveTab] = React.useState<BottomTab>('agent');
  const [overlayPanel, setOverlayPanel] = React.useState<OverlayPanel>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = React.useState(false);
  const networkState = useNetworkStatus();
  const loadHistory = useAIStore(s => s.loadHistory);

  // Handle share intents from other apps
  useShareIntent();

  React.useEffect(() => {
    loadHistory();
    void hydrateIdentity().then(() => {
      const savedToken = getToken();
      if (savedToken && !useConnectionStore.getState().connection.token) {
        useConnectionStore.getState().setConnection({ token: savedToken });
      }
    });
    void registerForPush();
  }, [loadHistory]);

  React.useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      void hydrateIdentity().then(() => {
        const savedToken = getToken();
        if (savedToken && !useConnectionStore.getState().connection.token) {
          useConnectionStore.getState().setConnection({ token: savedToken });
        }
        if (isIdentityExpired()) {
          void notify('Fleet identity expired', 'Your device certificate has expired — re-enroll in Settings → Fleet.');
        }
      });
    });
    return () => sub.remove();
  }, []);

  // Flush offline queue when we come back online
  const flushQueue = useAIStore(s => s.flushQueue);
  const prevNetworkRef = React.useRef(networkState);
  React.useEffect(() => {
    if (prevNetworkRef.current === 'offline' && networkState === 'online') {
      flushQueue();
    }
    prevNetworkRef.current = networkState;
  }, [networkState, flushQueue]);

  const handleSwitchTab = React.useCallback((tab: string) => {
    if (OVERLAY_SET.has(tab)) {
      setOverlayPanel(tab as OverlayPanel);
      return;
    }
    if (BOTTOM_TABS.some(t => t.id === tab)) {
      setOverlayPanel(null);
      setActiveTab(tab as BottomTab);
    }
  }, []);

  const isOffline = networkState === 'offline';

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <StatusBar barStyle="light-content" backgroundColor={colors.crust} />
        <SafeAreaView style={styles.container} edges={['top']}>
          {/* Offline indicator bar */}
          {isOffline && (
            <View style={styles.offlineBar}>
              <View style={styles.offlineDot} />
              <Text style={styles.offlineText}>Offline — local editing only</Text>
            </View>
          )}

          <View style={styles.content}>
            <ErrorBoundary panelName={overlayPanel ?? activeTab} resetKey={overlayPanel ?? activeTab}>
            {overlayPanel ? (
              <View style={{ flex: 1 }}>
                <TouchableOpacity style={styles.overlayBack} onPress={() => setOverlayPanel(null)}>
                  <Text style={styles.overlayBackText}>{'← Back'}</Text>
                </TouchableOpacity>
                {overlayPanel === 'ai' && <AIPanel />}
                {overlayPanel === 'search' && <SearchPanel />}
                {overlayPanel === 'git' && (
                  <OfflineGuard networkState={networkState} panelName="Git">
                    <GitPanel />
                  </OfflineGuard>
                )}
                {overlayPanel === 'security' && <SecurityToolsPanel />}
                {overlayPanel === 'workflows' && (
                  <OfflineGuard networkState={networkState} panelName="Workflows">
                    <WorkflowsPanel onLaunchWorkflow={() => { setOverlayPanel(null); setActiveTab('agent'); }} />
                  </OfflineGuard>
                )}
                {overlayPanel === 'media' && (
                  <OfflineGuard networkState={networkState} panelName="Media Studio">
                    <MediaStudioPanel />
                  </OfflineGuard>
                )}
                {overlayPanel === 'tickets' && (
                  <OfflineGuard networkState={networkState} panelName="Tickets">
                    <TicketsPanel />
                  </OfflineGuard>
                )}
                {overlayPanel === 'memory' && (
                  <OfflineGuard networkState={networkState} panelName="Memory">
                    <MemoryPanel />
                  </OfflineGuard>
                )}
                {overlayPanel === 'hub' && (
                  <OfflineGuard networkState={networkState} panelName="Remote Hub">
                    <RemoteHubPanel />
                  </OfflineGuard>
                )}
                {overlayPanel === 'processes' && (
                  <OfflineGuard networkState={networkState} panelName="Process Manager">
                    <ProcessManagerPanel />
                  </OfflineGuard>
                )}
                {overlayPanel === 'network' && <NetworkAnalyzerPanel />}
                {overlayPanel === 'exploit' && <ExploitGeneratorPanel />}
                {overlayPanel === 'fleet' && <FleetPanel />}
              </View>
            ) : (
              <>
                {activeTab === 'editor' && <EditorView />}
                {activeTab === 'agent' && (
                  <OfflineGuard networkState={networkState} panelName="Agent">
                    <AgentPanel />
                  </OfflineGuard>
                )}
                {activeTab === 'files' && (
                  <FileBrowser onFileOpened={() => { setOverlayPanel(null); setActiveTab('editor'); }} />
                )}
                {activeTab === 'terminal' && (
                  <OfflineGuard networkState={networkState} panelName="Terminal">
                    <RemoteTerminal />
                  </OfflineGuard>
                )}
                {activeTab === 'settings' && <SettingsView />}
              </>
            )}
            </ErrorBoundary>
          </View>

          <View style={styles.bottomNav}>
            {BOTTOM_TABS.map(tab => (
              <TouchableOpacity
                key={tab.id}
                style={styles.navTab}
                onPress={() => { setOverlayPanel(null); setActiveTab(tab.id); }}
              >
                <Text style={styles.navIcon}>{tab.icon}</Text>
                <Text style={[styles.navLabel, activeTab === tab.id && styles.navLabelActive]}>
                  {tab.label}
                </Text>
                {activeTab === tab.id && <View style={styles.navIndicator} />}
              </TouchableOpacity>
            ))}
          </View>

          <CommandPaletteFAB onPress={() => setCommandPaletteOpen(true)} />
          <CommandPalette
            visible={commandPaletteOpen}
            onClose={() => setCommandPaletteOpen(false)}
            onSwitchTab={handleSwitchTab}
          />
        </SafeAreaView>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.base },
  content: { flex: 1 },
  offlineBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 4,
    backgroundColor: colors.yellow + '20',
    borderBottomWidth: 1,
    borderBottomColor: colors.yellow + '40',
  },
  offlineDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.yellow,
  },
  offlineText: {
    color: colors.yellow,
    fontSize: 11,
    fontWeight: '600',
  },
  bottomNav: {
    flexDirection: 'row',
    backgroundColor: colors.crust,
    borderTopWidth: 1,
    borderTopColor: colors.surface0,
    paddingBottom: 4,
  },
  navTab: { flex: 1, alignItems: 'center', paddingVertical: 6, position: 'relative' },
  navIcon: { fontSize: 18, marginBottom: 2 },
  navLabel: { color: colors.overlay0, fontSize: 10, fontWeight: '500' },
  navLabelActive: { color: colors.mauve, fontWeight: '700' },
  navIndicator: {
    position: 'absolute', top: 0, left: '25%', right: '25%',
    height: 2, backgroundColor: colors.mauve,
    borderBottomLeftRadius: 2, borderBottomRightRadius: 2,
  },
  emptyEditor: {
    flex: 1, justifyContent: 'center', alignItems: 'center',
    backgroundColor: colors.base, gap: 8,
  },
  vibeTitle: { color: colors.mauve, fontSize: 22, fontWeight: '700' },
  vibeSubtitle: { color: colors.text, fontSize: 14 },
  vibeHint: { color: colors.subtext0, fontSize: 12, textAlign: 'center', maxWidth: 260, marginTop: 12 },
  overlayBack: {
    paddingHorizontal: 12, paddingVertical: 8,
    backgroundColor: colors.crust, borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  overlayBackText: { color: colors.blue, fontSize: 13, fontWeight: '600' },
  settingsContainer: { flex: 1, backgroundColor: colors.base },
  settingsHeader: {
    paddingHorizontal: 16, paddingVertical: 12,
    backgroundColor: colors.mantle, borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  settingsTitle: { color: colors.mauve, fontWeight: '700', fontSize: 16 },
  settingsSection: { marginTop: 16, paddingHorizontal: 16, gap: 1 },
  sectionLabel: { color: colors.overlay0, fontSize: 10, fontWeight: '700', letterSpacing: 1, marginBottom: 8 },
  settingRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingVertical: 12, paddingHorizontal: 12,
    backgroundColor: colors.surface0,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface1,
  },
  settingLabel: { color: colors.text, fontSize: 14 },
  settingValue: { color: colors.subtext0, fontSize: 13, fontFamily: 'monospace' },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  stepperBtn: {
    width: 28, height: 28, borderRadius: 6,
    backgroundColor: colors.surface1, justifyContent: 'center', alignItems: 'center',
  },
  stepperText: { color: colors.text, fontSize: 16, fontWeight: '700' },
  stepperValue: {
    color: colors.mauve, fontSize: 16, fontWeight: '600',
    width: 28, textAlign: 'center',
  },
  toggle: {
    color: colors.overlay0, fontSize: 12, fontWeight: '700',
    paddingHorizontal: 8, paddingVertical: 4, borderRadius: 4,
    backgroundColor: colors.surface1, overflow: 'hidden',
  },
  toggleOn: { color: colors.green, backgroundColor: colors.surface0 },
});
