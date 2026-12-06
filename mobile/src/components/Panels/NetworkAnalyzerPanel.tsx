import React, { useState, useCallback } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView,
  StyleSheet, ActivityIndicator, Platform,
} from 'react-native';
import { colors } from '../../theme/colors';

// ─── Types ──────────────────────────────────────────────────────

interface PingResult {
  host: string;
  status: 'success' | 'error' | 'timeout';
  latency: number;
  timestamp: number;
}

interface PortScanResult {
  port: number;
  status: 'open' | 'closed' | 'filtered';
  service: string;
}

interface HeaderInfo {
  key: string;
  value: string;
}

type AnalyzerTab = 'ping' | 'ports' | 'headers' | 'dns';

// ─── Common ports and their services ────────────────────────────

const COMMON_PORTS: { port: number; service: string }[] = [
  { port: 21, service: 'FTP' },
  { port: 22, service: 'SSH' },
  { port: 23, service: 'Telnet' },
  { port: 25, service: 'SMTP' },
  { port: 53, service: 'DNS' },
  { port: 80, service: 'HTTP' },
  { port: 443, service: 'HTTPS' },
  { port: 445, service: 'SMB' },
  { port: 3306, service: 'MySQL' },
  { port: 3389, service: 'RDP' },
  { port: 5432, service: 'PostgreSQL' },
  { port: 6379, service: 'Redis' },
  { port: 8080, service: 'HTTP Alt' },
  { port: 8443, service: 'HTTPS Alt' },
  { port: 8929, service: 'GitLab' },
  { port: 9877, service: 'State API' },
  { port: 11434, service: 'Ollama' },
];

function getServiceName(port: number): string {
  return COMMON_PORTS.find(p => p.port === port)?.service || '';
}

// ─── Component ──────────────────────────────────────────────────

export function NetworkAnalyzerPanel() {
  const [tab, setTab] = useState<AnalyzerTab>('ping');
  const [host, setHost] = useState('192.168.1.1');
  const [loading, setLoading] = useState(false);

  // Ping state
  const [pingResults, setPingResults] = useState<PingResult[]>([]);

  // Port scan state
  const [portResults, setPortResults] = useState<PortScanResult[]>([]);

  // Headers state
  const [headerUrl, setHeaderUrl] = useState('http://192.168.1.1:3100');
  const [headers, setHeaders] = useState<HeaderInfo[]>([]);
  const [headerError, setHeaderError] = useState('');

  // DNS state
  const [dnsHost, setDnsHost] = useState('');
  const [dnsResult, setDnsResult] = useState('');

  // ─── Ping ───────────────────────────────────────────────────

  const runPing = useCallback(async () => {
    setLoading(true);
    const results: PingResult[] = [];

    for (let i = 0; i < 5; i++) {
      const start = Date.now();
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        await fetch(`http://${host}:${80}`, {
          method: 'HEAD',
          signal: controller.signal,
        });
        clearTimeout(timeout);
        results.push({
          host,
          status: 'success',
          latency: Date.now() - start,
          timestamp: Date.now(),
        });
      } catch (err) {
        const elapsed = Date.now() - start;
        results.push({
          host,
          status: elapsed >= 3000 ? 'timeout' : 'error',
          latency: elapsed,
          timestamp: Date.now(),
        });
      }
      setPingResults([...results]);
      // Small delay between pings
      await new Promise(r => setTimeout(r, 500));
    }

    setLoading(false);
  }, [host]);

  // ─── Port Scan ──────────────────────────────────────────────

  const runPortScan = useCallback(async () => {
    setLoading(true);
    setPortResults([]);
    const results: PortScanResult[] = [];

    for (const { port, service } of COMMON_PORTS) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        await fetch(`http://${host}:${port}`, {
          method: 'HEAD',
          signal: controller.signal,
        });
        clearTimeout(timeout);
        results.push({ port, status: 'open', service: service || getServiceName(port) });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('abort')) {
          results.push({ port, status: 'filtered', service });
        } else {
          // Connection refused = port exists but closed; network error = filtered
          results.push({ port, status: 'closed', service });
        }
      }
      setPortResults([...results]);
    }

    setLoading(false);
  }, [host]);

  // ─── Header Fetch ───────────────────────────────────────────

  const fetchHeaders = useCallback(async () => {
    setLoading(true);
    setHeaders([]);
    setHeaderError('');

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(headerUrl, {
        method: 'HEAD',
        signal: controller.signal,
      });
      clearTimeout(timeout);

      const result: HeaderInfo[] = [];
      result.push({ key: 'Status', value: `${res.status} ${res.statusText}` });
      res.headers.forEach((value, key) => {
        result.push({ key, value });
      });
      setHeaders(result);
    } catch (err) {
      setHeaderError(err instanceof Error ? err.message : String(err));
    }

    setLoading(false);
  }, [headerUrl]);

  // ─── DNS Lookup ─────────────────────────────────────────────

  const runDnsLookup = useCallback(async () => {
    if (!dnsHost.trim()) return;
    setLoading(true);
    setDnsResult('');

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(dnsHost.trim())}&type=A`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      const data = await res.json();
      setDnsResult(JSON.stringify(data, null, 2));
    } catch (err) {
      setDnsResult(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }

    setLoading(false);
  }, [dnsHost]);

  // ─── Render ─────────────────────────────────────────────────

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Network Analyzer</Text>
      </View>

      {/* Tab bar */}
      <View style={styles.tabBar}>
        {(['ping', 'ports', 'headers', 'dns'] as AnalyzerTab[]).map(t => (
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

      <ScrollView style={styles.content} keyboardShouldPersistTaps="handled">
        {/* ── Ping Tab ── */}
        {tab === 'ping' && (
          <View style={styles.section}>
            <View style={styles.inputRow}>
              <TextInput
                style={styles.hostInput}
                value={host}
                onChangeText={setHost}
                placeholder="Target host..."
                placeholderTextColor={colors.overlay0}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <TouchableOpacity style={styles.runBtn} onPress={runPing} disabled={loading}>
                <Text style={styles.runBtnText}>{loading ? '...' : 'Ping'}</Text>
              </TouchableOpacity>
            </View>

            {pingResults.map((r, i) => (
              <View key={i} style={styles.resultRow}>
                <View style={[styles.statusDot, {
                  backgroundColor: r.status === 'success' ? colors.green
                    : r.status === 'timeout' ? colors.yellow : colors.red,
                }]} />
                <Text style={styles.resultText}>
                  {r.status === 'success' ? `Reply: ${r.latency}ms`
                    : r.status === 'timeout' ? `Timeout (${r.latency}ms)`
                    : `Error (${r.latency}ms)`}
                </Text>
              </View>
            ))}

            {pingResults.length > 0 && !loading && (
              <View style={styles.summaryBox}>
                <Text style={styles.summaryText}>
                  {pingResults.filter(r => r.status === 'success').length}/{pingResults.length} successful
                  {' '}| Avg: {Math.round(
                    pingResults.filter(r => r.status === 'success')
                      .reduce((sum, r) => sum + r.latency, 0) /
                    Math.max(1, pingResults.filter(r => r.status === 'success').length)
                  )}ms
                </Text>
              </View>
            )}
          </View>
        )}

        {/* ── Port Scan Tab ── */}
        {tab === 'ports' && (
          <View style={styles.section}>
            <View style={styles.inputRow}>
              <TextInput
                style={styles.hostInput}
                value={host}
                onChangeText={setHost}
                placeholder="Target host..."
                placeholderTextColor={colors.overlay0}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <TouchableOpacity style={styles.runBtn} onPress={runPortScan} disabled={loading}>
                <Text style={styles.runBtnText}>{loading ? '...' : 'Scan'}</Text>
              </TouchableOpacity>
            </View>

            {portResults.map((r) => (
              <View key={r.port} style={styles.portRow}>
                <Text style={styles.portNum}>{r.port}</Text>
                <Text style={styles.portService}>{r.service}</Text>
                <View style={[styles.portBadge, {
                  backgroundColor: r.status === 'open' ? colors.green + '22'
                    : r.status === 'filtered' ? colors.yellow + '22' : colors.surface0,
                }]}>
                  <Text style={[styles.portStatus, {
                    color: r.status === 'open' ? colors.green
                      : r.status === 'filtered' ? colors.yellow : colors.overlay0,
                  }]}>
                    {r.status}
                  </Text>
                </View>
              </View>
            ))}

            {loading && <ActivityIndicator color={colors.mauve} style={{ marginTop: 12 }} />}
          </View>
        )}

        {/* ── Headers Tab ── */}
        {tab === 'headers' && (
          <View style={styles.section}>
            <View style={styles.inputRow}>
              <TextInput
                style={styles.hostInput}
                value={headerUrl}
                onChangeText={setHeaderUrl}
                placeholder="URL to fetch headers..."
                placeholderTextColor={colors.overlay0}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <TouchableOpacity style={styles.runBtn} onPress={fetchHeaders} disabled={loading}>
                <Text style={styles.runBtnText}>{loading ? '...' : 'Fetch'}</Text>
              </TouchableOpacity>
            </View>

            {headerError ? <Text style={styles.errorText}>{headerError}</Text> : null}

            {headers.map((h, i) => (
              <View key={i} style={styles.headerRow}>
                <Text style={styles.headerKey}>{h.key}</Text>
                <Text style={styles.headerValue} selectable numberOfLines={2}>{h.value}</Text>
              </View>
            ))}
          </View>
        )}

        {/* ── DNS Tab ── */}
        {tab === 'dns' && (
          <View style={styles.section}>
            <View style={styles.inputRow}>
              <TextInput
                style={styles.hostInput}
                value={dnsHost}
                onChangeText={setDnsHost}
                placeholder="Domain to look up..."
                placeholderTextColor={colors.overlay0}
                autoCapitalize="none"
                autoCorrect={false}
                onSubmitEditing={runDnsLookup}
              />
              <TouchableOpacity style={styles.runBtn} onPress={runDnsLookup} disabled={loading}>
                <Text style={styles.runBtnText}>{loading ? '...' : 'Lookup'}</Text>
              </TouchableOpacity>
            </View>

            {dnsResult ? (
              <View style={styles.outputBox}>
                <Text style={styles.outputText} selectable>{dnsResult}</Text>
              </View>
            ) : null}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.mantle },
  header: {
    paddingHorizontal: 12, paddingVertical: 8,
    borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  headerTitle: { color: colors.text, fontWeight: '700', fontSize: 14 },
  tabBar: {
    flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: colors.surface0,
  },
  tab: { flex: 1, paddingVertical: 8, alignItems: 'center' },
  tabActive: { borderBottomWidth: 2, borderBottomColor: colors.mauve },
  tabText: { color: colors.overlay0, fontSize: 12, fontWeight: '600' },
  tabTextActive: { color: colors.mauve },
  content: { flex: 1 },
  section: { padding: 12, gap: 8 },
  inputRow: { flexDirection: 'row', gap: 8 },
  hostInput: {
    flex: 1, color: colors.text, fontSize: 13,
    paddingHorizontal: 10, paddingVertical: 6,
    backgroundColor: colors.surface0, borderRadius: 6,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  runBtn: {
    paddingHorizontal: 16, paddingVertical: 6,
    backgroundColor: colors.blue, borderRadius: 6,
    justifyContent: 'center',
  },
  runBtnText: { color: colors.crust, fontSize: 12, fontWeight: '700' },
  resultRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 4,
  },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
  resultText: {
    color: colors.text, fontSize: 12,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  summaryBox: {
    paddingHorizontal: 10, paddingVertical: 6,
    backgroundColor: colors.crust, borderRadius: 6,
    borderWidth: 1, borderColor: colors.surface0, marginTop: 4,
  },
  summaryText: { color: colors.subtext0, fontSize: 11 },
  portRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 4,
  },
  portNum: {
    color: colors.text, fontSize: 12, width: 48, textAlign: 'right',
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  portService: { flex: 1, color: colors.subtext0, fontSize: 11 },
  portBadge: {
    paddingHorizontal: 8, paddingVertical: 2, borderRadius: 4,
  },
  portStatus: { fontSize: 10, fontWeight: '700', textTransform: 'uppercase' },
  headerRow: {
    flexDirection: 'row', gap: 8, paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.surface0,
  },
  headerKey: {
    color: colors.blue, fontSize: 11, fontWeight: '600', width: 100,
  },
  headerValue: {
    flex: 1, color: colors.text, fontSize: 11,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  errorText: { color: colors.red, fontSize: 11, marginTop: 4 },
  outputBox: {
    backgroundColor: colors.crust, borderRadius: 6, padding: 10,
    borderWidth: 1, borderColor: colors.surface0,
  },
  outputText: {
    color: colors.text, fontSize: 11,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    lineHeight: 16,
  },
});
