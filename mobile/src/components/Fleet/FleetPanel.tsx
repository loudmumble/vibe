/**
 * FleetPanel — Phase C1 read-only structured-anarchy dashboard. Shows the State API snapshot
 * (projects/seeds, directives, sessions) + the session inbox, with an editable State API URL.
 * Control actions (C2) and the kill-switch (C3) layer on top of this read surface.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView, ActivityIndicator, StyleSheet, Alert } from 'react-native';
import { useFleetStore } from '../../stores/fleetStore';
import { getFleetSnapshot, getSessionInbox, createDirective, type FleetSnapshot, type FleetSessionItem } from '../../services/fleet';
import { revoke, denylist } from '../../services/darkwarden';
import { requireBiometric } from '../../services/biometric';
import { notify } from '../../services/notifications';
import { colors } from '../../theme/colors';

export function FleetPanel() {
  const { stateApiUrl, darkwardenUrl, setFleet } = useFleetStore();
  const [snapshot, setSnapshot] = useState<FleetSnapshot | null>(null);
  const [inbox, setInbox] = useState<FleetSessionItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [newDirective, setNewDirective] = useState('');
  const [issuing, setIssuing] = useState(false);
  const [killName, setKillName] = useState('');
  const [killing, setKilling] = useState(false);
  const [denied, setDenied] = useState<string[]>([]);
  const [audit, setAudit] = useState<string[]>([]);

  const loadDenylist = useCallback(async () => {
    const r = await denylist();
    if (r.success && r.names) setDenied(r.names);
  }, []);

  // KILL: confirm → biometric → revoke (direct to darkwarden) → audit. Fails closed.
  const doKill = useCallback(() => {
    const name = killName.trim();
    if (!name) return;
    Alert.alert(
      'Kill identity',
      `Revoke "${name}" directly via darkwarden? This reaps it fleet-wide and cannot be undone here.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'REVOKE',
          style: 'destructive',
          onPress: async () => {
            const bio = await requireBiometric(`Authorize kill of "${name}"`);
            if (!bio.ok) { setError(bio.error ?? 'Biometric required'); return; }
            setKilling(true);
            const r = await revoke(name);
            setKilling(false);
            const stamp = new Date().toISOString();
            if (r.success) {
              setAudit((a) => [`${stamp}  REVOKED ${name}`, ...a]);
              void notify('Fleet kill-switch', `Revoked ${name}`);
              setKillName('');
              void loadDenylist();
            } else {
              setAudit((a) => [`${stamp}  FAILED ${name}: ${r.error}`, ...a]);
              setError(r.error ?? 'Revoke failed');
            }
          },
        },
      ],
    );
  }, [killName, loadDenylist]);

  const refresh = useCallback(async () => {
    if (!stateApiUrl.trim()) { setError('Set the State API URL below.'); return; }
    setLoading(true);
    setError('');
    const [snap, inb] = await Promise.all([getFleetSnapshot(), getSessionInbox()]);
    setLoading(false);
    if (snap.success && snap.snapshot) setSnapshot(snap.snapshot);
    else setError(snap.error ?? 'Failed to read fleet state');
    if (inb.success && inb.items) setInbox(inb.items);
  }, [stateApiUrl]);

  useEffect(() => { if (stateApiUrl.trim()) void refresh(); }, [refresh, stateApiUrl]);

  const issueDirective = useCallback(async () => {
    if (!newDirective.trim()) return;
    setIssuing(true);
    const r = await createDirective({ title: newDirective.trim() });
    setIssuing(false);
    if (r.success) { setNewDirective(''); void refresh(); }
    else setError(r.error ?? 'Failed to issue directive');
  }, [newDirective, refresh]);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>🛰️ Fleet</Text>
        <TouchableOpacity onPress={refresh} disabled={loading} style={styles.refreshBtn}>
          {loading ? <ActivityIndicator size="small" color={colors.mauve} /> : <Text style={styles.refreshText}>↻ Refresh</Text>}
        </TouchableOpacity>
      </View>

      <View style={styles.configRow}>
        <Text style={styles.configLabel}>State API</Text>
        <TextInput
          style={styles.configInput}
          value={stateApiUrl}
          onChangeText={(v) => setFleet({ stateApiUrl: v.trim() })}
          placeholder="https://host/  (command-center)"
          placeholderTextColor={colors.overlay0}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>

      <View style={styles.controlRow}>
        <TextInput
          style={styles.configInput}
          value={newDirective}
          onChangeText={setNewDirective}
          placeholder="Issue a new directive…"
          placeholderTextColor={colors.overlay0}
        />
        <TouchableOpacity
          onPress={issueDirective}
          disabled={!newDirective.trim() || issuing}
          style={[styles.issueBtn, (!newDirective.trim() || issuing) && { opacity: 0.4 }]}
        >
          {issuing ? <ActivityIndicator size="small" color={colors.base} /> : <Text style={styles.issueText}>Issue</Text>}
        </TouchableOpacity>
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <ScrollView style={styles.body} contentContainerStyle={{ paddingBottom: 24 }}>
        <View style={styles.killSection}>
          <Text style={styles.killLabel}>⚠ KILL SWITCH — direct to darkwarden</Text>
          <View style={styles.row2}>
            <TextInput
              style={styles.configInput}
              value={darkwardenUrl}
              onChangeText={(v) => setFleet({ darkwardenUrl: v.trim() })}
              placeholder="darkwarden URL"
              placeholderTextColor={colors.overlay0}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <TouchableOpacity onPress={loadDenylist} style={styles.smallBtn}><Text style={styles.smallBtnText}>↻ denylist</Text></TouchableOpacity>
          </View>
          {denied.length > 0 ? <Text style={styles.cardMeta}>revoked: {denied.join(', ')}</Text> : null}
          <View style={styles.row2}>
            <TextInput
              style={styles.configInput}
              value={killName}
              onChangeText={setKillName}
              placeholder="identity name to revoke"
              placeholderTextColor={colors.overlay0}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <TouchableOpacity onPress={doKill} disabled={!killName.trim() || killing} style={[styles.killBtn, (!killName.trim() || killing) && { opacity: 0.4 }]}>
              {killing ? <ActivityIndicator size="small" color={colors.base} /> : <Text style={styles.killBtnText}>REVOKE</Text>}
            </TouchableOpacity>
          </View>
          {audit.map((a, i) => (<Text key={i} style={styles.auditLine}>{a}</Text>))}
        </View>

        <Section title={`PROJECTS (${snapshot?.projects.length ?? 0})`}>
          {(snapshot?.projects ?? []).map((p, i) => (
            <View key={String(p.name ?? i)} style={styles.card}>
              <Text style={styles.cardTitle}>{String(p.name ?? '(unnamed)')}</Text>
              {p.current_state ? <Text style={styles.cardMeta}>state: {String(p.current_state)}</Text> : null}
              {p.next_action ? <Text style={styles.cardMeta}>next: {String(p.next_action)}</Text> : null}
            </View>
          ))}
        </Section>

        <Section title={`DIRECTIVES (${snapshot?.directives.length ?? 0})`}>
          {(snapshot?.directives ?? []).map((d, i) => (
            <View key={String(d.id ?? i)} style={styles.card}>
              <Text style={styles.cardTitle}>{String(d.title ?? d.id ?? '(directive)')}</Text>
              {d.severity ? <Text style={[styles.badge, sevColor(String(d.severity))]}>{String(d.severity)}</Text> : null}
            </View>
          ))}
        </Section>

        <Section title={`SESSION INBOX (${inbox.length})`}>
          {inbox.map((s, i) => (
            <View key={String(s.id ?? i)} style={styles.card}>
              <Text style={styles.cardTitle}>{String(s.agentId ?? s.id ?? 'session')}</Text>
              {s.status ? <Text style={styles.cardMeta}>{String(s.status)}</Text> : null}
              {s.summary ? <Text style={styles.cardMeta} numberOfLines={2}>{String(s.summary)}</Text> : null}
            </View>
          ))}
        </Section>

        {!snapshot && !loading && !error ? (
          <Text style={styles.hint}>Set the State API URL above to read the fleet.</Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <View style={styles.section}>
    <Text style={styles.sectionLabel}>{title}</Text>
    {children}
  </View>
);

function sevColor(sev: string) {
  const s = sev.toLowerCase();
  if (s.includes('crit') || s.includes('high')) return { color: colors.red };
  if (s.includes('med')) return { color: colors.yellow };
  return { color: colors.overlay0 };
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.base },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0 },
  title: { color: colors.mauve, fontSize: 18, fontWeight: '700' },
  refreshBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, backgroundColor: colors.surface0 },
  refreshText: { color: colors.text, fontSize: 12, fontWeight: '600' },
  configRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0 },
  configLabel: { color: colors.overlay0, fontSize: 12 },
  configInput: { flex: 1, color: colors.text, fontSize: 13, backgroundColor: colors.surface0, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 6 },
  controlRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0 },
  issueBtn: { backgroundColor: colors.mauve, borderRadius: 6, paddingHorizontal: 14, paddingVertical: 8 },
  issueText: { color: colors.base, fontSize: 12, fontWeight: '700' },
  error: { color: colors.red, fontSize: 12, padding: 12 },
  body: { flex: 1 },
  section: { paddingHorizontal: 12, paddingTop: 12 },
  sectionLabel: { color: colors.overlay0, fontSize: 11, fontWeight: '700', letterSpacing: 1, marginBottom: 6 },
  card: { backgroundColor: colors.surface0, borderRadius: 8, padding: 10, marginBottom: 6 },
  cardTitle: { color: colors.text, fontSize: 13, fontWeight: '600' },
  cardMeta: { color: colors.subtext0, fontSize: 11, marginTop: 2 },
  badge: { fontSize: 10, fontWeight: '700', marginTop: 4 },
  hint: { color: colors.overlay0, fontSize: 12, textAlign: 'center', padding: 24 },
  killSection: { margin: 12, padding: 10, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.red, backgroundColor: 'rgba(243,139,168,0.06)' },
  killLabel: { color: colors.red, fontSize: 12, fontWeight: '700', marginBottom: 8 },
  row2: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
  smallBtn: { backgroundColor: colors.surface0, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 8 },
  smallBtnText: { color: colors.text, fontSize: 11 },
  killBtn: { backgroundColor: colors.red, borderRadius: 6, paddingHorizontal: 14, paddingVertical: 8 },
  killBtnText: { color: colors.base, fontSize: 12, fontWeight: '800' },
  auditLine: { color: colors.subtext0, fontSize: 10, fontFamily: 'monospace', marginTop: 4 },
});
