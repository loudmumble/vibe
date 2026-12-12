import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet, ActivityIndicator } from 'react-native';
import { vibeApi } from '../../services/vibeApi';
import { colors } from '../../theme/colors';

type WorkflowTab = 'speckit' | 'icm' | 'engineering';

const SPECKIT_WORKFLOWS = [
  { cmd: '/speckit.constitution', title: 'Constitution', desc: 'Establish project principles and non-negotiables' },
  { cmd: '/speckit.specify', title: 'Specify', desc: 'Draft a structured feature specification' },
  { cmd: '/speckit.plan', title: 'Plan', desc: 'Create technical architecture and implementation plan' },
  { cmd: '/speckit.tasks', title: 'Tasks', desc: 'Generate ordered, testable task breakdown' },
  { cmd: '/speckit.implement', title: 'Implement', desc: 'Execute the planned tasks step-by-step' },
];

const ENGINEERING_WORKFLOWS = [
  { cmd: '/vplan', title: 'Vibe Plan (/vplan)', desc: 'End-to-end plan, edit, and verification workflow' },
  { cmd: '/review', title: 'Fresh-Eyes Review', desc: 'Adversarial review of current diff via secondary reviewer' },
  { cmd: '/land', title: 'Land Side-Branch PR', desc: 'Secret-scan, push side-branch, and open PR (never main)' },
  { cmd: '/debug-investigate', title: 'Debug & Investigate', desc: 'Structured root-cause hypothesis and fix workflow' },
  { cmd: '/domain-modeling', title: 'Domain Modeling', desc: 'Clarify invariants, boundaries, and state transitions' },
];

export function WorkflowsPanel({ onLaunchWorkflow }: { onLaunchWorkflow?: () => void }) {
  const [tab, setTab] = useState<WorkflowTab>('icm');
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [icmInfo, setIcmInfo] = useState<{ initialized?: boolean; root?: string; files?: string[] } | null>(null);
  const [graphNodes, setGraphNodes] = useState<Array<{ id: string; label?: string; path?: string }>>([]);

  const loadIcm = useCallback(async () => {
    setLoading(true);
    const res = await vibeApi.getIcmStatus();
    if (res.success && res.result) {
      setIcmInfo({
        initialized: res.result.initialized,
        root: res.result.root,
        files: res.result.files,
      });
    } else {
      setStatusMsg(res.error || 'Failed to read ICM status');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (tab === 'icm') void loadIcm();
  }, [tab, loadIcm]);

  const triggerSlash = async (cmd: string) => {
    setStatusMsg(`Launching ${cmd}…`);
    const res = await vibeApi.sendPrompt(cmd);
    if (res.success && !res.result?.error) {
      setStatusMsg(`Launched ${cmd} on desktop orchestrator.`);
      onLaunchWorkflow?.();
    } else {
      setStatusMsg(res.error || res.result?.error || `Failed to run ${cmd}`);
    }
  };

  const buildGraph = async () => {
    setLoading(true);
    setStatusMsg('Building ICM knowledge graph…');
    const res = await vibeApi.buildIcmGraph();
    if (res.success && res.result?.success) {
      setGraphNodes(res.result.nodes ?? []);
      setStatusMsg(`Loaded ${(res.result.nodes ?? []).length} ICM graph nodes.`);
    } else {
      setStatusMsg(res.error || res.result?.error || 'Failed to build ICM graph');
    }
    setLoading(false);
  };

  return (
    <View style={styles.container}>
      <View style={styles.tabs}>
        {([
          { id: 'speckit', label: 'Spec-Kit' },
          { id: 'icm', label: 'ICM Architect' },
          { id: 'engineering', label: 'Engineering' },
        ] as const).map((t) => (
          <TouchableOpacity
            key={t.id}
            style={[styles.tab, tab === t.id && styles.tabActive]}
            onPress={() => setTab(t.id)}
          >
            <Text style={[styles.tabText, tab === t.id && styles.tabTextActive]}>{t.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {statusMsg ? <Text style={styles.statusBanner}>{statusMsg}</Text> : null}

      <ScrollView contentContainerStyle={styles.body}>
        {tab === 'speckit' &&
          SPECKIT_WORKFLOWS.map((w) => (
            <View key={w.cmd} style={styles.card}>
              <Text style={styles.cardTitle}>{w.title}</Text>
              <Text style={styles.cardDesc}>{w.desc}</Text>
              <TouchableOpacity style={styles.runBtn} onPress={() => void triggerSlash(w.cmd)}>
                <Text style={styles.runBtnText}>Run {w.cmd}</Text>
              </TouchableOpacity>
            </View>
          ))}

        {tab === 'icm' && (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>ICM Architect Workspace</Text>
              {loading && <ActivityIndicator size="small" color={colors.mauve} />}
            </View>
            <Text style={styles.cardDesc}>
              Status: {icmInfo?.initialized ? `Initialized (${icmInfo.files?.length ?? 0} files)` : 'Not initialized in current CWD'}
            </Text>
            <View style={styles.btnRow}>
              <TouchableOpacity style={styles.runBtn} onPress={() => void triggerSlash('/icm-init')}>
                <Text style={styles.runBtnText}>/icm-init</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.runBtn} onPress={() => void triggerSlash('/icm-validate')}>
                <Text style={styles.runBtnText}>/icm-validate</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.runBtn} onPress={buildGraph}>
                <Text style={styles.runBtnText}>Build Graph</Text>
              </TouchableOpacity>
            </View>
            {graphNodes.length > 0 && (
              <View style={{ marginTop: 8, gap: 4 }}>
                <Text style={styles.subHeader}>Graph Nodes ({graphNodes.length})</Text>
                {graphNodes.slice(0, 20).map((n) => (
                  <Text key={n.id} style={styles.nodeItem}>• {n.label || n.id}</Text>
                ))}
              </View>
            )}
          </View>
        )}

        {tab === 'engineering' &&
          ENGINEERING_WORKFLOWS.map((w) => (
            <View key={w.cmd} style={styles.card}>
              <Text style={styles.cardTitle}>{w.title}</Text>
              <Text style={styles.cardDesc}>{w.desc}</Text>
              <TouchableOpacity style={styles.runBtn} onPress={() => void triggerSlash(w.cmd)}>
                <Text style={styles.runBtnText}>Run {w.cmd}</Text>
              </TouchableOpacity>
            </View>
          ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.base },
  tabs: { flexDirection: 'row', backgroundColor: colors.mantle, borderBottomWidth: 1, borderBottomColor: colors.surface0 },
  tab: { flex: 1, paddingVertical: 10, alignItems: 'center' },
  tabActive: { borderBottomWidth: 2, borderBottomColor: colors.mauve },
  tabText: { color: colors.subtext0, fontSize: 12, fontWeight: '600' },
  tabTextActive: { color: colors.mauve },
  statusBanner: { paddingHorizontal: 12, paddingVertical: 6, backgroundColor: colors.surface0, color: colors.blue, fontSize: 11 },
  body: { padding: 12, gap: 10 },
  card: { backgroundColor: colors.mantle, borderRadius: 10, padding: 12, borderWidth: 1, borderColor: colors.surface0, gap: 6 },
  cardTitle: { color: colors.text, fontSize: 14, fontWeight: '700' },
  cardDesc: { color: colors.subtext0, fontSize: 12 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  btnRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  runBtn: {
    alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6,
    backgroundColor: 'rgba(203,166,247,0.16)', borderWidth: 1, borderColor: colors.mauve,
  },
  runBtnText: { color: colors.mauve, fontSize: 12, fontWeight: '700' },
  subHeader: { color: colors.blue, fontSize: 12, fontWeight: '700' },
  nodeItem: { color: colors.subtext1, fontSize: 11 },
});
