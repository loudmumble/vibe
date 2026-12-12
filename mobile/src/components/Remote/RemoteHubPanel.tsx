import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView, StyleSheet, ActivityIndicator,
} from 'react-native';
import { vibeApi } from '../../services/vibeApi';
import { colors } from '../../theme/colors';

type HubTab = 'autoresearch' | 'auditor' | 'benchmarks';

const EVAL_PRESETS = [
  { id: 'vitest', label: 'Vitest', cmd: 'npx vitest run', metric: 'tests_passed', dir: 'higher' as const },
  { id: 'pytest', label: 'Pytest', cmd: 'pytest -q', metric: 'pytest_passed', dir: 'higher' as const },
  { id: 'cargo', label: 'Cargo', cmd: 'cargo test', metric: 'cargo_passed', dir: 'higher' as const },
  { id: 'go', label: 'Go Bench', cmd: 'go test -bench=. ./...', metric: 'ns_per_op', dir: 'lower' as const },
  { id: 'ml', label: 'ML val_bpb', cmd: 'python3 train.py --eval-only', metric: 'val_bpb', dir: 'lower' as const },
];

export function RemoteHubPanel() {
  const [tab, setTab] = useState<HubTab>('autoresearch');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string>('');

  // AutoResearch state
  const [arState, setArState] = useState<Record<string, unknown> | null>(null);
  const [arHistory, setArHistory] = useState<Array<Record<string, unknown>>>([]);
  const [evalCommand, setEvalCommand] = useState('npx vitest run');
  const [metricName, setMetricName] = useState('tests_passed');
  const [metricDirection, setMetricDirection] = useState<'lower' | 'higher'>('higher');
  const [targetFiles, setTargetFiles] = useState('');

  // Auditor state
  const [auditReport, setAuditReport] = useState<Record<string, unknown> | null>(null);

  // Benchmarks state
  const [benchRuns, setBenchRuns] = useState<Array<Record<string, unknown>>>([]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setMessage('');
    if (tab === 'autoresearch') {
      const [st, hist] = await Promise.all([
        vibeApi.getAutoResearchStatus(),
        vibeApi.getAutoResearchHistory(),
      ]);
      if (st.success && st.result?.state) setArState(st.result.state);
      if (hist.success && Array.isArray(hist.result?.experiments)) setArHistory(hist.result.experiments);
    } else if (tab === 'benchmarks') {
      const hist = await vibeApi.getBenchmarkHistory();
      if (hist.success && Array.isArray(hist.result?.runs)) setBenchRuns(hist.result.runs);
    }
    setLoading(false);
  }, [tab]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleStartAutoResearch = async () => {
    const stateRes = await vibeApi.getOrchestratorState();
    const workspacePath = stateRes.result?.state?.cwd || '';
    if (!workspacePath) {
      setMessage('Link a workspace folder on desktop or Files tab first.');
      return;
    }
    const files = targetFiles.split(',').map((s) => s.trim()).filter(Boolean);
    const res = await vibeApi.startAutoResearch({
      workspacePath,
      evalCommand,
      metricName,
      metricDirection,
      targetFiles: files.length > 0 ? files : ['src/index.ts'],
    });
    setMessage(res.success && !res.result?.error ? 'AutoResearch started on desktop.' : (res.error || res.result?.error || 'Failed to start AutoResearch'));
    await refresh();
  };

  const handleRunAudit = async () => {
    setLoading(true);
    setMessage('Running Code Auditor on desktop…');
    const res = await vibeApi.runAuditorNow();
    if (res.success && res.result?.report) {
      setAuditReport(res.result.report);
      setMessage('Audit complete.');
    } else {
      setMessage(res.error || res.result?.error || 'Audit failed');
    }
    setLoading(false);
  };

  return (
    <View style={styles.container}>
      <View style={styles.tabs}>
        {([
          { id: 'autoresearch', label: '🔬 AutoRes' },
          { id: 'auditor', label: '🛡 Auditor' },
          { id: 'benchmarks', label: '📊 Bench' },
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

      {message ? <Text style={styles.banner}>{message}</Text> : null}
      {loading && <ActivityIndicator size="small" color={colors.mauve} style={{ margin: 8 }} />}

      <ScrollView contentContainerStyle={styles.body}>
        {tab === 'autoresearch' && (
          <>
            <View style={styles.card}>
              <View style={styles.rowBetween}>
                <Text style={styles.cardTitle}>AutoResearch Engine</Text>
                <Text style={styles.badge}>{String(arState?.status ?? 'idle')}</Text>
              </View>
              <View style={styles.presetRow}>
                {EVAL_PRESETS.map((p) => (
                  <TouchableOpacity
                    key={p.id}
                    style={styles.presetChip}
                    onPress={() => {
                      setEvalCommand(p.cmd);
                      setMetricName(p.metric);
                      setMetricDirection(p.dir);
                    }}
                  >
                    <Text style={styles.presetText}>{p.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              <TextInput
                value={targetFiles}
                onChangeText={setTargetFiles}
                placeholder="Target files (comma-separated, e.g. src/app.ts)"
                placeholderTextColor={colors.overlay0}
                style={styles.input}
              />
              <TextInput
                value={evalCommand}
                onChangeText={setEvalCommand}
                placeholder="Eval command"
                placeholderTextColor={colors.overlay0}
                style={styles.input}
              />
              <View style={styles.btnRow}>
                <TouchableOpacity style={styles.primaryBtn} onPress={handleStartAutoResearch}>
                  <Text style={styles.primaryBtnText}>▶ Start</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.dangerBtn}
                  onPress={async () => {
                    await vibeApi.stopAutoResearch();
                    setMessage('Stop requested.');
                    await refresh();
                  }}
                >
                  <Text style={styles.dangerBtnText}>■ Stop</Text>
                </TouchableOpacity>
              </View>
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Recent Experiments ({arHistory.length})</Text>
              {arHistory.length === 0 ? (
                <Text style={styles.subText}>No recorded experiments yet.</Text>
              ) : (
                arHistory.slice(0, 10).map((exp, idx) => (
                  <Text key={idx} style={styles.subText}>
                    {exp.kept ? '✓' : '✗'} #{String(exp.iteration ?? idx + 1)} — {String(exp.agentProposal ?? 'experiment')}
                  </Text>
                ))
              )}
            </View>
          </>
        )}

        {tab === 'auditor' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Cross-Model Code Auditor</Text>
            <Text style={styles.subText}>
              Triggers an independent security &amp; bug audit on the active desktop workspace.
            </Text>
            <TouchableOpacity style={styles.primaryBtn} onPress={handleRunAudit}>
              <Text style={styles.primaryBtnText}>🛡 Run Audit Now</Text>
            </TouchableOpacity>
            {auditReport && (
              <Text style={styles.monoBlock}>
                {JSON.stringify(auditReport, null, 2).slice(0, 2000)}
              </Text>
            )}
          </View>
        )}

        {tab === 'benchmarks' && (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.cardTitle}>Benchmark Runs ({benchRuns.length})</Text>
              <TouchableOpacity
                style={styles.dangerBtn}
                onPress={() => void vibeApi.abortBenchmark()}
              >
                <Text style={styles.dangerBtnText}>Abort Active</Text>
              </TouchableOpacity>
            </View>
            {benchRuns.length === 0 ? (
              <Text style={styles.subText}>No benchmark history found on desktop.</Text>
            ) : (
              benchRuns.slice(0, 12).map((run, idx) => (
                <View key={idx} style={styles.runItem}>
                  <Text style={styles.runTitle}>{String(run.model ?? run.id ?? `Run ${idx + 1}`)}</Text>
                  <Text style={styles.subText}>
                    Score: {String(run.score ?? run.passRate ?? 'N/A')} · Status: {String(run.status ?? 'done')}
                  </Text>
                </View>
              ))
            )}
          </View>
        )}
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
  banner: { paddingHorizontal: 12, paddingVertical: 6, backgroundColor: colors.surface0, color: colors.blue, fontSize: 11 },
  body: { padding: 12, gap: 10 },
  card: { backgroundColor: colors.mantle, borderRadius: 10, padding: 12, borderWidth: 1, borderColor: colors.surface0, gap: 8 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  cardTitle: { color: colors.text, fontSize: 14, fontWeight: '700' },
  badge: { color: colors.mauve, fontSize: 11, fontWeight: '700', textTransform: 'uppercase' },
  presetRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  presetChip: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.surface1 },
  presetText: { color: colors.blue, fontSize: 11, fontWeight: '600' },
  input: {
    backgroundColor: colors.base, color: colors.text, borderRadius: 6,
    borderWidth: 1, borderColor: colors.surface1, paddingHorizontal: 10, paddingVertical: 6, fontSize: 12,
  },
  btnRow: { flexDirection: 'row', gap: 8 },
  primaryBtn: { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 7, borderRadius: 6, backgroundColor: colors.mauve },
  primaryBtnText: { color: colors.crust, fontSize: 12, fontWeight: '700' },
  dangerBtn: { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 7, borderRadius: 6, backgroundColor: 'rgba(243,139,168,0.16)', borderWidth: 1, borderColor: colors.red },
  dangerBtnText: { color: colors.red, fontSize: 12, fontWeight: '700' },
  subText: { color: colors.subtext0, fontSize: 12 },
  monoBlock: { color: colors.text, fontSize: 10, backgroundColor: colors.crust, padding: 8, borderRadius: 6 },
  runItem: { paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.surface0 },
  runTitle: { color: colors.text, fontSize: 12, fontWeight: '700' },
});
