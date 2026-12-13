import React, { useState, useEffect, useCallback, useRef } from 'react';
import { View, Text, TouchableOpacity, TextInput, Linking, StyleSheet, ActivityIndicator } from 'react-native';
import { vibeApi, type RemoteMcpServer, type RemoteProviderInfo } from '../../services/vibeApi';
import {
  COLAB_NOTEBOOK_URL,
  isProtectedDesktopTransport,
  parseColabConnectString,
} from '../../services/colabConnect';
import {
  formatLlamaCliArgs,
  getEngramPlePath,
  hasQwen4EngramOffload,
  parseLlamaCliArgs,
  setEngramPlePath,
  toggleQwen4EngramOffload,
} from '../../services/llamaCliArgs';
import { useConnectionStore } from '../../stores/connectionStore';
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
  const [colabInput, setColabInput] = useState('');
  const [colabBusy, setColabBusy] = useState(false);
  const [desktopColabSafe, setDesktopColabSafe] = useState<boolean | null>(null);
  const [pendingColabConfirm, setPendingColabConfirm] = useState<{
    url: string;
    apiKey: string;
    contextSize: number;
    model?: string;
  } | null>(null);
  const [colabMsg, setColabMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [llamaArgsOpen, setLlamaArgsOpen] = useState(false);
  const [llamaArgsText, setLlamaArgsText] = useState('');
  const llamaArgsDirtyRef = useRef(false);
  const [llamaArgsBusy, setLlamaArgsBusy] = useState(false);
  const [llamaArgsMsg, setLlamaArgsMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async (forceSyncArgs = false) => {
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
      setDesktopColabSafe(provRes.result?.capabilities?.colabSafeConfigure === true);
      const llamaProv = provRes.result.providers.find((p) => p.id === 'llamacpp');
      if (llamaProv) {
        if (llamaProv.llamacppMode === 'binary') {
          setLlamaArgsOpen(true);
        }
        if ((forceSyncArgs || !llamaArgsDirtyRef.current) && Array.isArray(llamaProv.llamacppArgs)) {
          setLlamaArgsText(formatLlamaCliArgs(llamaProv.llamacppArgs));
        }
      }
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

  const handleOpenColabNotebook = async () => {
    try {
      await Linking.openURL(COLAB_NOTEBOOK_URL);
    } catch {
      setColabMsg({ ok: false, text: 'Could not open Colab URL in browser.' });
    }
  };

  const handleRequestColab = () => {
    const parsed = parseColabConnectString(colabInput);
    if (!parsed.ok) {
      setPendingColabConfirm(null);
      setColabMsg({ ok: false, text: parsed.error });
      return;
    }
    const conn = useConnectionStore.getState().connection;
    if (!isProtectedDesktopTransport(conn.host, conn.useSSL)) {
      setPendingColabConfirm(null);
      setColabMsg({
        ok: false,
        text: 'Refused to send Colab API key over plaintext HTTP. Enable TLS/HTTPS (useSSL) or use strict loopback first.',
      });
      return;
    }
    setColabMsg(null);
    setPendingColabConfirm(parsed.config);
  };

  const handleConfirmColab = async () => {
    if (!pendingColabConfirm) return;
    const conn = useConnectionStore.getState().connection;
    if (!isProtectedDesktopTransport(conn.host, conn.useSSL)) {
      setPendingColabConfirm(null);
      setColabMsg({
        ok: false,
        text: 'Refused to send Colab API key over plaintext HTTP. Enable TLS/HTTPS (useSSL) or use strict loopback first.',
      });
      return;
    }

    setColabBusy(true);
    setColabMsg(null);

    // Verify Desktop advertises safe Colab persistence + durable embedding opt-out BEFORE transmitting the key
    let capOk = desktopColabSafe === true;
    if (!capOk) {
      const capCheck = await vibeApi.listProviders();
      capOk = Boolean(capCheck.success && capCheck.result?.capabilities?.colabSafeConfigure === true);
      setDesktopColabSafe(capOk);
    }
    if (!capOk) {
      setColabMsg({
        ok: false,
        text: 'Desktop Vibe does not advertise safe Colab persistence / embedding isolation. Update Desktop Vibe before applying remotely.',
      });
      setColabBusy(false);
      return;
    }

    const { url, apiKey, contextSize, model } = pendingColabConfirm;
    const res = await vibeApi.configureProvider('llamacpp', {
      enabled: true,
      baseUrl: url,
      apiKey,
      skipEmbeddingSync: true,
      llamacpp: {
        mode: 'server',
        baseUrl: url,
        contextSize,
      },
    });
    if (!res.success || res.result?.success === false) {
      setColabMsg({
        ok: false,
        text: res.result?.error || res.error || 'Failed to configure desktop llama.cpp server',
      });
      setColabBusy(false);
      return;
    }
    if (res.result?.superseded) {
      setPendingColabConfirm(null);
      await load();
      setColabMsg({ ok: false, text: 'Another llama.cpp update superseded this connection; reloaded active endpoint.' });
      setColabBusy(false);
      return;
    }
    await vibeApi.refreshModels();
    await load();
    if (res.result?.authError) {
      setColabMsg({ ok: false, text: `Saved endpoint, but authentication failed: ${res.result.authError}` });
      setColabBusy(false);
      return;
    }
    if (res.result?.discoveryError) {
      setColabMsg({ ok: false, text: `Saved endpoint, but model discovery failed: ${res.result.discoveryError}` });
      setColabBusy(false);
      return;
    }
    const count = res.result?.modelCount ?? 0;
    if (count === 0) {
      setColabMsg({
        ok: false,
        text: 'Saved endpoint, but no models were discovered (verify Cell 3 is running and the key is valid).',
      });
      setColabBusy(false);
      return;
    }
    setPendingColabConfirm(null);
    setColabInput('');
    const modelLabel = model ? ` (${model})` : '';
    setColabMsg({
      ok: true,
      text: `Colab GPU connected${modelLabel} · ${count} model${count === 1 ? '' : 's'} · ${Math.round(contextSize / 1024)}K ctx (embeddings kept local)`,
    });
    setColabBusy(false);
  };

  const handleSaveLlamaArgs = async () => {
    const parsed = parseLlamaCliArgs(llamaArgsText);
    if (!parsed.ok) {
      setLlamaArgsMsg({ ok: false, text: parsed.error });
      return;
    }
    setLlamaArgsBusy(true);
    setLlamaArgsMsg(null);
    const res = await vibeApi.configureProvider('llamacpp', {
      skipEmbeddingSync: true,
      llamacpp: { args: parsed.args },
    });
    if (!res.success || res.result?.success === false) {
      setLlamaArgsMsg({
        ok: false,
        text: res.result?.error || res.error || 'Failed to save llama.cpp binary CLI args',
      });
      setLlamaArgsBusy(false);
      return;
    }
    llamaArgsDirtyRef.current = false;
    setLlamaArgsMsg({
      ok: true,
      text: parsed.args.length > 0
        ? `Saved ${parsed.args.length} binary CLI arg${parsed.args.length === 1 ? '' : 's'} on desktop`
        : 'Cleared extra binary CLI args on desktop',
    });
    await load(true);
    setLlamaArgsBusy(false);
  };

  const llamaProvider = providers.find((p) => p.id === 'llamacpp');
  const parsedLlamaArgs = parseLlamaCliArgs(llamaArgsText);
  const engramOffloadOn = parsedLlamaArgs.ok && hasQwen4EngramOffload(parsedLlamaArgs.args);
  const engramPlePath = parsedLlamaArgs.ok ? getEngramPlePath(parsedLlamaArgs.args) : '';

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

      <View style={styles.subBlock}>
        <View style={styles.rowBetween}>
          <Text style={styles.subTitle}>☁ Google Colab GPU Backend</Text>
          <TouchableOpacity onPress={handleOpenColabNotebook}>
            <Text style={styles.linkText}>Open Notebook ↗</Text>
          </TouchableOpacity>
        </View>
        <Text style={styles.colabHint}>
          Run the Colab notebook on your L4/A100/H100 GPU, then paste Cell 3&apos;s connect string to point Desktop Vibe at it.
        </Text>
        <View style={styles.colabRow}>
          <TextInput
            style={styles.colabInput}
            value={colabInput}
            onChangeText={(v) => {
              setColabInput(v);
              if (pendingColabConfirm) setPendingColabConfirm(null);
            }}
            placeholder="vibe-colab://connect?url=https://..."
            placeholderTextColor={colors.overlay0}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
          />
          <TouchableOpacity
            style={[styles.colabBtn, (colabBusy || !colabInput.trim()) && styles.colabBtnDisabled]}
            disabled={colabBusy || !colabInput.trim()}
            onPress={handleRequestColab}
          >
            <Text style={styles.colabBtnText}>{colabBusy ? '…' : 'Review'}</Text>
          </TouchableOpacity>
        </View>
        {pendingColabConfirm ? (
          <View style={styles.confirmBox}>
            <Text style={styles.confirmText}>
              Replace Desktop llama.cpp endpoint with {pendingColabConfirm.url}
              {pendingColabConfirm.model ? ` (${pendingColabConfirm.model})` : ''} · {Math.round(pendingColabConfirm.contextSize / 1024)}K ctx? Embeddings remain local.
            </Text>
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 6 }}>
              <TouchableOpacity
                style={[styles.colabBtn, colabBusy && styles.colabBtnDisabled]}
                disabled={colabBusy}
                onPress={handleConfirmColab}
              >
                <Text style={styles.colabBtnText}>{colabBusy ? 'Connecting…' : 'Confirm & Switch'}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.cancelBtn}
                disabled={colabBusy}
                onPress={() => setPendingColabConfirm(null)}
              >
                <Text style={styles.cancelBtnText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}
        {colabMsg ? (
          <Text style={[styles.colabMsg, { color: colabMsg.ok ? colors.green : colors.red }]}>
            {colabMsg.text}
          </Text>
        ) : null}
      </View>

      {llamaProvider && (
        <View style={styles.subBlock}>
          <TouchableOpacity
            style={styles.rowBetween}
            onPress={() => setLlamaArgsOpen((v) => !v)}
          >
            <Text style={styles.subTitle}>
              ⚙ llama.cpp Binary · Engram &amp; Extra CLI Args ({llamaProvider.llamacppMode ?? 'server'})
            </Text>
            <Text style={styles.linkText}>{llamaArgsOpen ? 'Hide ▲' : 'Edit ▼'}</Text>
          </TouchableOpacity>
          {llamaArgsOpen && (
            <>
              <TouchableOpacity
                style={styles.row}
                disabled={!parsedLlamaArgs.ok}
                onPress={() => {
                  if (!parsedLlamaArgs.ok) return;
                  const next = toggleQwen4EngramOffload(parsedLlamaArgs.args, !engramOffloadOn);
                  setLlamaArgsText(formatLlamaCliArgs(next));
                  llamaArgsDirtyRef.current = true;
                }}
              >
                <Text style={styles.label}>Qwen4 Engram SSD Offload</Text>
                <Text style={[styles.value, { color: engramOffloadOn ? colors.green : colors.overlay1 }]}>
                  {engramOffloadOn ? 'ON' : 'OFF'}
                </Text>
              </TouchableOpacity>
              <TextInput
                style={styles.colabInput}
                value={engramPlePath}
                editable={parsedLlamaArgs.ok}
                onChangeText={(val) => {
                  if (!parsedLlamaArgs.ok) return;
                  const next = setEngramPlePath(parsedLlamaArgs.args, val);
                  setLlamaArgsText(formatLlamaCliArgs(next));
                  llamaArgsDirtyRef.current = true;
                }}
                placeholder="Engram Table --ple path (e.g. /path/to/engram-Q8_0.gguf)"
                placeholderTextColor={colors.overlay0}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <View style={styles.colabRow}>
                <TextInput
                  style={styles.colabInput}
                  value={llamaArgsText}
                  onChangeText={(val) => {
                    setLlamaArgsText(val);
                    llamaArgsDirtyRef.current = true;
                  }}
                  placeholder="-ngl 99 --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU"
                  placeholderTextColor={colors.overlay0}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <TouchableOpacity
                  style={[styles.colabBtn, (llamaArgsBusy || !parsedLlamaArgs.ok) && styles.colabBtnDisabled]}
                  disabled={llamaArgsBusy || !parsedLlamaArgs.ok}
                  onPress={handleSaveLlamaArgs}
                >
                  <Text style={styles.colabBtnText}>{llamaArgsBusy ? '…' : 'Save'}</Text>
                </TouchableOpacity>
              </View>
              {!parsedLlamaArgs.ok ? (
                <Text style={[styles.colabMsg, { color: colors.red }]}>{parsedLlamaArgs.error}</Text>
              ) : llamaArgsMsg ? (
                <Text style={[styles.colabMsg, { color: llamaArgsMsg.ok ? colors.green : colors.red }]}>
                  {llamaArgsMsg.text}
                </Text>
              ) : null}
            </>
          )}
        </View>
      )}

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
  colabHint: { color: colors.overlay1, fontSize: 11, lineHeight: 15 },
  colabRow: { flexDirection: 'row', gap: 6, alignItems: 'center', marginTop: 4 },
  colabInput: {
    flex: 1,
    backgroundColor: colors.surface0,
    color: colors.text,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.surface2,
  },
  colabBtn: {
    backgroundColor: colors.blue,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 6,
  },
  colabBtnDisabled: { opacity: 0.45 },
  colabBtnText: { color: colors.crust, fontSize: 12, fontWeight: '700' },
  colabMsg: { fontSize: 11, marginTop: 2 },
  confirmBox: {
    marginTop: 6,
    padding: 8,
    borderRadius: 6,
    backgroundColor: colors.surface0,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.yellow,
  },
  confirmText: { color: colors.text, fontSize: 11, lineHeight: 15 },
  cancelBtn: {
    backgroundColor: colors.surface1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 6,
  },
  cancelBtnText: { color: colors.subtext0, fontSize: 12, fontWeight: '600' },
});
