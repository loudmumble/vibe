import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView,
  StyleSheet, Platform,
} from 'react-native';
import { colors } from '../../theme/colors';

type ToolTab = 'encode' | 'hash' | 'jwt' | 'network';

// ─── Encoding/Decoding ────────────────────────────────────────────

type EncodingTool = 'base64' | 'hex' | 'url' | 'rot13' | 'binary';

function base64Encode(s: string): string {
  // React Native compatible base64
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = Array.from(s).map(c => c.charCodeAt(0));
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    result += chars[b0 >> 2];
    result += chars[((b0 & 3) << 4) | (b1 >> 4)];
    result += i + 1 < bytes.length ? chars[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    result += i + 2 < bytes.length ? chars[b2 & 63] : '=';
  }
  return result;
}

function base64Decode(s: string): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = s.replace(/[^A-Za-z0-9+/=]/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const b0 = chars.indexOf(clean[i]);
    const b1 = chars.indexOf(clean[i + 1]);
    const b2 = chars.indexOf(clean[i + 2]);
    const b3 = chars.indexOf(clean[i + 3]);
    bytes.push((b0 << 2) | (b1 >> 4));
    if (b2 !== -1 && clean[i + 2] !== '=') bytes.push(((b1 & 15) << 4) | (b2 >> 2));
    if (b3 !== -1 && clean[i + 3] !== '=') bytes.push(((b2 & 3) << 6) | b3);
  }
  return String.fromCharCode(...bytes);
}

function hexEncode(s: string): string {
  return Array.from(s).map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ');
}

function hexDecode(s: string): string {
  const hex = s.replace(/\s+/g, '');
  let result = '';
  for (let i = 0; i < hex.length; i += 2) {
    result += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  }
  return result;
}

function rot13(s: string): string {
  return s.replace(/[a-zA-Z]/g, c => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}

function binaryEncode(s: string): string {
  return Array.from(s).map(c => c.charCodeAt(0).toString(2).padStart(8, '0')).join(' ');
}

function binaryDecode(s: string): string {
  return s.trim().split(/\s+/).map(b => String.fromCharCode(parseInt(b, 2))).join('');
}

function encode(tool: EncodingTool, input: string): string {
  switch (tool) {
    case 'base64': return base64Encode(input);
    case 'hex': return hexEncode(input);
    case 'url': return encodeURIComponent(input);
    case 'rot13': return rot13(input);
    case 'binary': return binaryEncode(input);
  }
}

function decode(tool: EncodingTool, input: string): string {
  switch (tool) {
    case 'base64': return base64Decode(input);
    case 'hex': return hexDecode(input);
    case 'url': return decodeURIComponent(input);
    case 'rot13': return rot13(input); // ROT13 is its own inverse
    case 'binary': return binaryDecode(input);
  }
}

// ─── Simple Hash (djb2 + fnv1a — no crypto module needed) ─────────

function djb2Hash(s: string): string {
  let hash = 5381;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) + hash + s.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function fnv1aHash(s: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function crc32(s: string): string {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i);
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
    }
  }
  return ((crc ^ 0xFFFFFFFF) >>> 0).toString(16).padStart(8, '0');
}

// ─── JWT Decoder ──────────────────────────────────────────────────

interface JWTDecoded {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signature: string;
}

function decodeJWT(token: string): JWTDecoded | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(base64Decode(parts[0].replace(/-/g, '+').replace(/_/g, '/')));
    const payload = JSON.parse(base64Decode(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    return { header, payload, signature: parts[2] };
  } catch {
    return null;
  }
}

// ─── Component ────────────────────────────────────────────────────

const ENCODING_TOOLS: { id: EncodingTool; label: string }[] = [
  { id: 'base64', label: 'B64' },
  { id: 'hex', label: 'HEX' },
  { id: 'url', label: 'URL' },
  { id: 'rot13', label: 'ROT13' },
  { id: 'binary', label: 'BIN' },
];

export function SecurityToolsPanel() {
  const [tab, setTab] = useState<ToolTab>('encode');
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [encodingTool, setEncodingTool] = useState<EncodingTool>('base64');
  const [jwtInput, setJwtInput] = useState('');
  const [jwtResult, setJwtResult] = useState<JWTDecoded | null>(null);
  const [jwtError, setJwtError] = useState('');

  const handleEncode = () => {
    try { setOutput(encode(encodingTool, input)); } catch { setOutput('Error encoding'); }
  };
  const handleDecode = () => {
    try { setOutput(decode(encodingTool, input)); } catch { setOutput('Error decoding'); }
  };

  const handleJWTDecode = () => {
    const result = decodeJWT(jwtInput);
    if (result) {
      setJwtResult(result);
      setJwtError('');
    } else {
      setJwtResult(null);
      setJwtError('Invalid JWT token');
    }
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Security Tools</Text>
      </View>

      {/* Tab bar */}
      <View style={styles.tabBar}>
        {([
          { id: 'encode' as ToolTab, label: 'Encode' },
          { id: 'hash' as ToolTab, label: 'Hash' },
          { id: 'jwt' as ToolTab, label: 'JWT' },
        ]).map(t => (
          <TouchableOpacity
            key={t.id}
            style={[styles.tab, tab === t.id && styles.tabActive]}
            onPress={() => setTab(t.id)}
          >
            <Text style={[styles.tabText, tab === t.id && styles.tabTextActive]}>{t.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView style={styles.content} keyboardShouldPersistTaps="handled">
        {tab === 'encode' && (
          <View style={styles.section}>
            {/* Tool selector */}
            <View style={styles.toolSelector}>
              {ENCODING_TOOLS.map(t => (
                <TouchableOpacity
                  key={t.id}
                  style={[styles.toolBtn, encodingTool === t.id && styles.toolBtnActive]}
                  onPress={() => setEncodingTool(t.id)}
                >
                  <Text style={[styles.toolBtnText, encodingTool === t.id && styles.toolBtnTextActive]}>
                    {t.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={styles.label}>Input</Text>
            <TextInput
              style={styles.textArea}
              value={input}
              onChangeText={setInput}
              multiline
              placeholder="Enter text..."
              placeholderTextColor={colors.overlay0}
            />

            <View style={styles.buttonRow}>
              <TouchableOpacity style={styles.actionBtn} onPress={handleEncode}>
                <Text style={styles.actionBtnText}>Encode</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.actionBtn, styles.actionBtnAlt]} onPress={handleDecode}>
                <Text style={styles.actionBtnText}>Decode</Text>
              </TouchableOpacity>
            </View>

            <Text style={styles.label}>Output</Text>
            <View style={styles.outputBox}>
              <Text style={styles.outputText} selectable>{output || 'Result will appear here'}</Text>
            </View>
          </View>
        )}

        {tab === 'hash' && (
          <View style={styles.section}>
            <Text style={styles.label}>Input</Text>
            <TextInput
              style={styles.textArea}
              value={input}
              onChangeText={setInput}
              multiline
              placeholder="Enter text to hash..."
              placeholderTextColor={colors.overlay0}
            />

            {input.trim() ? (
              <View style={styles.hashResults}>
                <View style={styles.hashRow}>
                  <Text style={styles.hashLabel}>DJB2</Text>
                  <Text style={styles.hashValue} selectable>{djb2Hash(input)}</Text>
                </View>
                <View style={styles.hashRow}>
                  <Text style={styles.hashLabel}>FNV-1a</Text>
                  <Text style={styles.hashValue} selectable>{fnv1aHash(input)}</Text>
                </View>
                <View style={styles.hashRow}>
                  <Text style={styles.hashLabel}>CRC32</Text>
                  <Text style={styles.hashValue} selectable>{crc32(input)}</Text>
                </View>
                <View style={styles.hashRow}>
                  <Text style={styles.hashLabel}>Length</Text>
                  <Text style={styles.hashValue}>{input.length} chars, {new TextEncoder().encode(input).length} bytes</Text>
                </View>
              </View>
            ) : null}
          </View>
        )}

        {tab === 'jwt' && (
          <View style={styles.section}>
            <Text style={styles.label}>JWT Token</Text>
            <TextInput
              style={styles.textArea}
              value={jwtInput}
              onChangeText={setJwtInput}
              multiline
              placeholder="Paste JWT token (eyJ...)..."
              placeholderTextColor={colors.overlay0}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <TouchableOpacity style={styles.actionBtn} onPress={handleJWTDecode}>
              <Text style={styles.actionBtnText}>Decode JWT</Text>
            </TouchableOpacity>

            {jwtError ? <Text style={styles.errorText}>{jwtError}</Text> : null}

            {jwtResult && (
              <View style={styles.jwtResults}>
                <Text style={styles.jwtSectionLabel}>Header</Text>
                <View style={styles.outputBox}>
                  <Text style={styles.outputText} selectable>
                    {JSON.stringify(jwtResult.header, null, 2)}
                  </Text>
                </View>

                <Text style={styles.jwtSectionLabel}>Payload</Text>
                <View style={styles.outputBox}>
                  <Text style={styles.outputText} selectable>
                    {JSON.stringify(jwtResult.payload, null, 2)}
                  </Text>
                </View>

                {/* Show expiry if present */}
                {typeof jwtResult.payload.exp === 'number' && (
                  <View style={styles.jwtMeta}>
                    <Text style={styles.jwtMetaLabel}>Expires:</Text>
                    <Text style={[styles.jwtMetaValue, {
                      color: Date.now() / 1000 > jwtResult.payload.exp ? colors.red : colors.green,
                    }]}>
                      {new Date(jwtResult.payload.exp * 1000).toLocaleString()}
                      {Date.now() / 1000 > jwtResult.payload.exp ? ' (EXPIRED)' : ' (valid)'}
                    </Text>
                  </View>
                )}

                <Text style={styles.jwtSectionLabel}>Signature</Text>
                <View style={styles.outputBox}>
                  <Text style={styles.outputText} selectable>{jwtResult.signature}</Text>
                </View>
              </View>
            )}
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
  label: { color: colors.subtext0, fontSize: 11, fontWeight: '600', textTransform: 'uppercase' },
  textArea: {
    color: colors.text, fontSize: 13, padding: 10, minHeight: 80,
    backgroundColor: colors.surface0, borderRadius: 6, textAlignVertical: 'top',
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  toolSelector: {
    flexDirection: 'row', gap: 4, flexWrap: 'wrap',
  },
  toolBtn: {
    paddingHorizontal: 12, paddingVertical: 6,
    backgroundColor: colors.surface0, borderRadius: 4,
  },
  toolBtnActive: { backgroundColor: colors.mauve },
  toolBtnText: { color: colors.subtext0, fontSize: 11, fontWeight: '600' },
  toolBtnTextActive: { color: colors.crust },
  buttonRow: { flexDirection: 'row', gap: 8 },
  actionBtn: {
    flex: 1, paddingVertical: 8, backgroundColor: colors.blue,
    borderRadius: 4, alignItems: 'center',
  },
  actionBtnAlt: { backgroundColor: colors.peach },
  actionBtnText: { color: colors.crust, fontSize: 12, fontWeight: '700' },
  outputBox: {
    backgroundColor: colors.crust, borderRadius: 6, padding: 10,
    borderWidth: 1, borderColor: colors.surface0,
  },
  outputText: {
    color: colors.text, fontSize: 12,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    lineHeight: 18,
  },
  hashResults: { gap: 4 },
  hashRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 6, paddingHorizontal: 8,
    backgroundColor: colors.surface0, borderRadius: 4,
  },
  hashLabel: {
    color: colors.blue, fontSize: 10, fontWeight: '700', width: 48,
    textTransform: 'uppercase',
  },
  hashValue: {
    flex: 1, color: colors.text, fontSize: 12,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  errorText: { color: colors.red, fontSize: 11, marginTop: 4 },
  jwtResults: { gap: 8, marginTop: 8 },
  jwtSectionLabel: {
    color: colors.mauve, fontSize: 11, fontWeight: '700', textTransform: 'uppercase',
  },
  jwtMeta: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 4, paddingHorizontal: 8,
    backgroundColor: colors.surface0, borderRadius: 4,
  },
  jwtMetaLabel: { color: colors.subtext0, fontSize: 11 },
  jwtMetaValue: { fontSize: 11, fontWeight: '600' },
});
