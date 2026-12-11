/**
 * ConnectionSettings — editable config for the desktop/VM Vibe backend the app connects to.
 * Edits the single connectionStore that the transport client reads, replacing the old
 * read-only, per-store connection display. Shows live reachability via useNetworkStatus.
 */
import React from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { useConnectionStore } from '../../stores/connectionStore';
import { useNetworkStatus } from '../../hooks/useNetworkStatus';
import { enroll } from '../../services/darkwarden';
import {
  getIdentity,
  clearIdentity,
  hasMtlsIdentity,
  isIdentityExpired,
  saveToken,
  getToken,
  NATIVE_MTLS_SUPPORTED,
} from '../../services/identity';
import { colors } from '../../theme/colors';

export function ConnectionSettings() {
  const { connection, setConnection } = useConnectionStore();
  const status = useNetworkStatus();

  // Fleet identity (darkwarden mTLS) — kept in the secure keystore.
  const [dwUrl, setDwUrl] = React.useState('');
  const [joinToken, setJoinToken] = React.useState('');
  const [enrolling, setEnrolling] = React.useState(false);
  const [enrollError, setEnrollError] = React.useState<string | null>(null);
  const [idTick, setIdTick] = React.useState(0); // re-render after enroll/clear
  // eslint-disable-next-line react-hooks/exhaustive-deps -- idTick explicitly invalidates cached keystore read
  const identity = React.useMemo(() => getIdentity(), [idTick]);
  const expired = React.useMemo(() => (identity ? isIdentityExpired() : false), [identity]);

  // Sync hydrated keystore token into connectionStore if not yet populated
  React.useEffect(() => {
    const stored = getToken();
    if (stored && !connection.token) {
      setConnection({ token: stored });
    }
  }, [connection.token, setConnection]);

  const handleTokenChange = (raw: string) => {
    const token = raw.length ? raw : undefined;
    setConnection({ token });
    void saveToken(token ?? null);
  };

  const handleEnroll = async () => {
    setEnrolling(true);
    setEnrollError(null);
    const r = await enroll(dwUrl, joinToken);
    setEnrolling(false);
    setIdTick((t) => t + 1);
    if (r.success) {
      setJoinToken('');
    } else if (r.error) {
      setEnrollError(r.error);
    }
  };
  const handleClearIdentity = async () => {
    await clearIdentity();
    setEnrollError(null);
    setIdTick((t) => t + 1);
  };

  const statusColor =
    status === 'online' ? colors.green : status === 'offline' ? colors.red : colors.overlay0;

  const portStepper = (value: number, key: 'apiPort' | 'wsPort') => (
    <View style={styles.stepper}>
      <TouchableOpacity onPress={() => setConnection({ [key]: Math.max(1, value - 1) })} style={styles.stepperBtn}>
        <Text style={styles.stepperText}>-</Text>
      </TouchableOpacity>
      <Text style={styles.stepperValue}>{value}</Text>
      <TouchableOpacity onPress={() => setConnection({ [key]: Math.min(65535, value + 1) })} style={styles.stepperBtn}>
        <Text style={styles.stepperText}>+</Text>
      </TouchableOpacity>
    </View>
  );

  return (
    <>
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionLabel}>DESKTOP BACKEND</Text>
        <Text style={[styles.status, { color: statusColor }]}>● {status}</Text>
      </View>

      <View style={styles.row}>
        <Text style={styles.label}>Host</Text>
        <TextInput
          style={styles.input}
          value={connection.host}
          onChangeText={(host) => setConnection({ host: host.trim() })}
          placeholder="192.168.50.x"
          placeholderTextColor={colors.overlay0}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>

      <View style={styles.row}>
        <Text style={styles.label}>API port (HTTP / RPC)</Text>
        {portStepper(connection.apiPort, 'apiPort')}
      </View>

      <View style={styles.row}>
        <Text style={styles.label}>WS port (terminal / events)</Text>
        {portStepper(connection.wsPort, 'wsPort')}
      </View>

      <TouchableOpacity style={styles.row} onPress={() => setConnection({ useSSL: !connection.useSSL })}>
        <Text style={styles.label}>TLS (https / wss)</Text>
        <Text style={[styles.toggle, connection.useSSL && styles.toggleOn]}>{connection.useSSL ? 'ON' : 'OFF'}</Text>
      </TouchableOpacity>

      <View style={styles.row}>
        <Text style={styles.label}>API token</Text>
        <TextInput
          style={styles.input}
          value={connection.token ?? ''}
          onChangeText={handleTokenChange}
          placeholder={NATIVE_MTLS_SUPPORTED ? '(mTLS preferred)' : 'VIBE_API_TOKEN (required)'}
          placeholderTextColor={colors.overlay0}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
        />
      </View>
    </View>

    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionLabel}>FLEET IDENTITY (mTLS)</Text>
        <Text style={[styles.status, { color: identity ? (expired ? colors.red : colors.green) : colors.overlay0 }]}>
          {identity ? (expired ? '● expired' : hasMtlsIdentity() ? '● enrolled' : '● partial') : '○ none'}
        </Text>
      </View>

      {!NATIVE_MTLS_SUPPORTED && (
        <Text style={styles.notice}>
          Note: React Native fetch/SSE cannot attach client certificates natively yet. Keep an API token configured above for authenticated requests.
        </Text>
      )}

      {enrollError && <Text style={styles.errorText}>{enrollError}</Text>}

      {identity ? (
        <>
          <View style={styles.row}>
            <Text style={styles.label}>Identity</Text>
            <Text style={styles.settingValueText}>{identity.name ?? '(unnamed)'}</Text>
          </View>
          {identity.notAfter && (
            <View style={styles.row}>
              <Text style={styles.label}>Expires</Text>
              <Text style={[styles.settingValueText, expired && { color: colors.red }]}>
                {new Date(identity.notAfter).toLocaleString()}
              </Text>
            </View>
          )}
          <TouchableOpacity style={[styles.actionBtn, styles.actionDanger]} onPress={handleClearIdentity}>
            <Text style={styles.actionDangerText}>Clear identity</Text>
          </TouchableOpacity>
        </>
      ) : (
        <>
          <View style={styles.row}>
            <Text style={styles.label}>darkwarden URL</Text>
            <TextInput
              style={styles.input}
              value={dwUrl}
              onChangeText={setDwUrl}
              placeholder="https://darkwarden:port"
              placeholderTextColor={colors.overlay0}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
          <View style={styles.row}>
            <Text style={styles.label}>Join token</Text>
            <TextInput
              style={styles.input}
              value={joinToken}
              onChangeText={setJoinToken}
              placeholder="single-use join token"
              placeholderTextColor={colors.overlay0}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
            />
          </View>
          <TouchableOpacity
            style={[styles.actionBtn, (!dwUrl || !joinToken || enrolling) && styles.actionDisabled]}
            onPress={handleEnroll}
            disabled={!dwUrl || !joinToken || enrolling}
          >
            {enrolling ? <ActivityIndicator color={colors.base} /> : <Text style={styles.actionText}>Enroll device</Text>}
          </TouchableOpacity>
        </>
      )}
    </View>
    </>
  );
}

const styles = StyleSheet.create({
  section: { paddingHorizontal: 16, paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.surface0 },
  sectionHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  sectionLabel: { color: colors.overlay0, fontSize: 11, fontWeight: '700', letterSpacing: 1 },
  status: { fontSize: 11, fontWeight: '600' },
  notice: { color: colors.yellow, fontSize: 11, lineHeight: 15, marginBottom: 8 },
  errorText: { color: colors.red, fontSize: 11, marginBottom: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 8 },
  label: { color: colors.text, fontSize: 13, flexShrink: 1 },
  input: { color: colors.text, fontSize: 13, backgroundColor: colors.surface0, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 6, minWidth: 150, textAlign: 'right' },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stepperBtn: { width: 28, height: 28, borderRadius: 6, backgroundColor: colors.surface0, alignItems: 'center', justifyContent: 'center' },
  stepperText: { color: colors.text, fontSize: 16 },
  stepperValue: { color: colors.mauve, fontSize: 13, fontWeight: '600', minWidth: 44, textAlign: 'center' },
  toggle: { color: colors.overlay0, fontSize: 13, fontWeight: '700' },
  toggleOn: { color: colors.green },
  settingValueText: { color: colors.subtext0, fontSize: 13 },
  actionBtn: { marginTop: 10, backgroundColor: colors.mauve, borderRadius: 8, paddingVertical: 10, alignItems: 'center' },
  actionText: { color: colors.base, fontSize: 13, fontWeight: '700' },
  actionDisabled: { opacity: 0.4 },
  actionDanger: { backgroundColor: 'transparent', borderWidth: StyleSheet.hairlineWidth, borderColor: colors.red },
  actionDangerText: { color: colors.red, fontSize: 13, fontWeight: '700' },
});
