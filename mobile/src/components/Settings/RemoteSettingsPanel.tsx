import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { vibeApi, type RemoteMcpServer, type RemoteProviderInfo } from '../../services/vibeApi';
import { colors } from '../../theme/colors';

const PERMISSION_MODES = ['risky', 'all', 'auto'] as const;
const RUNNER_MODES = ['auto', 'required', 'off'] as const;

/**
 * RemoteSettingsPanel — live remote control of desktop Vibe's AI providers,
 * secret redaction, permission & Tool Runner modes, sandbox backend, and MCP servers.
 */
export function RemoteSettingsPanel() {
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [providers, setProviders] = useState<RemoteProviderInfo[]>([]);
  const [permMode, setPermMode] = useState<'auto' | 'risky' | 'all'>('risky');
  const [runnerMode, setRunnerMode] = useState<'auto' | 'required' | 'off'>('auto');
  const [secretRedaction, setSecretRedaction] = useState(true);
  const [sandboxResolved, setSandboxResolved] = useState<string>('unknown');
  const [mcpServers, setMcpServers] = useState<RemoteMcpServer[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    const [provRes, permRes, sbRes, mcpRes, stRes] = await Promise.all([
      vibeApi.listProviders(),
      vibeApi.getPermissions(),
      vibeApi.getSandboxStatus(),
      vibeApi.listMcpServers(),
      vibeApi.getOrchestratorState(),
    ]);

    if (provRes.success && Array.isArray(provRes.result?.providers)) {
      setProviders(provRes.result.providers);
    }
    if (permRes.success && permRes.result) {
      if (permRes.result.mode) setPermMode(permRes.result.mode);
      if (permRes.result.runnerMode) setRunnerMode(permRes.result.runnerMode);
    }
    if (sbRes.success && sbRes.result?.resolved) {
      setSandboxResolved(sbRes.result.resolved);
    }
    if (mcpRes.success && Array.isArray(mcpRes.result)) {
      setMcpServers(mcpRes.result);
    }
    if (stRes.success && typeof stRes.result?.state?.secretRedactionEnabled === 'boolean') {
      setSecretRedaction(stRes.result.state.secretRedactionEnabled);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const cyclePermMode = async () => {
    const next = PERMISSION_MODES[(PERMISSION_MODES.indexOf(permMode) + 1) % PERMISSION_MODES.length];
    const res = await vibeApi.setPermissionMode(next);
    if (res.success) {
      setPermMode(next);
      setStatusMsg(`Permission mode set to ${next}`);
    }
  };

  const cycleRunnerMode = async () => {
    const next = RUNNER_MODES[(RUNNER_MODES.indexOf(runnerMode) + 1) % RUNNER_MODES.length];
    const res = await vibeApi.setRunnerMode(next);
    if (res.success) {
      setRunnerMode(next);
      setStatusMsg(`Tool Runner mode set to ${next}`);
    }
  };

  const toggleRedaction = async () => {
    const next = !secretRedaction;
    const res = await vibeApi.setSecretRedaction(next);
    if (res.success) {
      setSecretRedaction(next);
      setStatusMsg(`Secret redaction ${next ? 'enabled' : 'disabled'}`);
    }
  };

  const handleRefreshModels = async () => {
    setStatusMsg('Refreshing desktop models…');
    const res = await vibeApi.refreshModels();
    setStatusMsg(res.success ? 'Desktop models refreshed.' : (res.error || 'Refresh failed'));
    await load();
  };

  return (
    <View style={styles.section}>
      <View style={styles.rowBetween}>
        <Text style={styles.sectionLabel}>DESKTOP REMOTE CONTROLS</Text>
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          {loading && <ActivityIndicator size="small" color={colors.mauve} />}
          <TouchableOpacity onPress={handleRefreshModels}>
            <Text style={styles.linkText}>↻ Models</Text>
          </TouchableOpacity>
        </View>
      </View>

      {statusMsg ? <Text style={styles.status}>{statusMsg}</Text> : null}

      <TouchableOpacity style={styles.row} onPress={cyclePermMode}>
        <Text style={styles.label}>Approval Mode</Text>
        <Text style={styles.value}>{permMode.toUpperCase()}</Text>
      </TouchableOpacity>

      <TouchableOpacity style={styles.row} onPress={cycleRunnerMode}>
        <Text style={styles.label}>Tool Runner Isolation</Text>
        <Text style={styles.value}>{runnerMode.toUpperCase()}</Text>
      </TouchableOpacity>

      <TouchableOpacity style={styles.row} onPress={toggleRedaction}>
        <Text style={styles.label}>Secret Redaction</Text>
        <Text style={[styles.value, { color: secretRedaction ? colors.green : colors.yellow }]}>
          {secretRedaction ? 'ON' : 'OFF'}
        </Text>
      </TouchableOpacity>

      <View style={styles.row}>
        <Text style={styles.label}>Active Sandbox Backend</Text>
        <Text style={styles.value}>{sandboxResolved}</Text>
      </View>

      {providers.length > 0 && (
        <View style={styles.subBlock}>
          <Text style={styles.subTitle}>Desktop Providers ({providers.length})</Text>
          {providers.map((p) => (
            <View key={p.id} style={styles.miniRow}>
              <Text style={styles.miniName}>{p.name || p.id}</Text>
              <Text style={[styles.miniStatus, p.enabled && { color: colors.green }]}>
                {p.enabled ? `ON (${p.modelCount ?? 0})` : 'OFF'}
              </Text>
            </View>
          ))}
        </View>
      )}

      {mcpServers.length > 0 && (
        <View style={styles.subBlock}>
          <Text style={styles.subTitle}>MCP Servers ({mcpServers.length})</Text>
          {mcpServers.map((s) => (
            <View key={s.id} style={styles.miniRow}>
              <Text style={styles.miniName}>{s.name || s.id}</Text>
              <TouchableOpacity
                onPress={async () => {
                  if (s.connected) await vibeApi.disconnectMcpServer(s.id);
                  else await vibeApi.connectMcpServer(s.id);
                  await load();
                }}
              >
                <Text style={[styles.linkText, s.connected && { color: colors.green }]}>
                  {s.connected ? 'Connected (Disconnect)' : 'Connect'}
                </Text>
              </TouchableOpacity>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { padding: 14, borderBottomWidth: 1, borderBottomColor: colors.surface0, gap: 6 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  sectionLabel: { color: colors.overlay1, fontSize: 11, fontWeight: '700', letterSpacing: 1 },
  linkText: { color: colors.blue, fontSize: 11, fontWeight: '700' },
  status: { color: colors.green, fontSize: 11 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6 },
  label: { color: colors.text, fontSize: 13 },
  value: { color: colors.mauve, fontSize: 12, fontWeight: '700' },
  subBlock: { marginTop: 6, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.surface1, gap: 4 },
  subTitle: { color: colors.subtext0, fontSize: 11, fontWeight: '700' },
  miniRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 2 },
  miniName: { color: colors.subtext1, fontSize: 12 },
  miniStatus: { color: colors.overlay1, fontSize: 11, fontWeight: '600' },
});
