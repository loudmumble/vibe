import React, { useRef, useCallback, useState, useMemo } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { useTerminalStore } from '../../stores/terminalStore';
import { useConnectionStore } from '../../stores/connectionStore';
import { wsUrl as transportWsUrl, wsDisplayUrl as transportWsDisplayUrl } from '../../services/transport';
import { colors } from '../../theme/colors';

/**
 * Special key toolbar buttons for mobile terminal usage.
 * These send escape sequences or special characters through the WebSocket.
 */
const SPECIAL_KEYS: { label: string; key: string }[] = [
  { label: 'ESC',  key: '\x1b' },
  { label: 'TAB',  key: '\t' },
  { label: 'CTRL', key: '' }, // Modifier — handled separately
  { label: '↑',    key: '\x1b[A' },
  { label: '↓',    key: '\x1b[B' },
  { label: '←',    key: '\x1b[D' },
  { label: '→',    key: '\x1b[C' },
  { label: 'HOME', key: '\x1b[H' },
  { label: 'END',  key: '\x1b[F' },
];

/** Catppuccin Mocha xterm theme as JSON for injection into WebView */
const XTERM_THEME = JSON.stringify({
  background: colors.base,
  foreground: colors.text,
  cursor: colors.pink,
  cursorAccent: colors.base,
  selectionBackground: colors.surface1 + '80',
  black: colors.surface1,
  red: colors.red,
  green: colors.green,
  yellow: colors.yellow,
  blue: colors.blue,
  magenta: colors.pink,
  cyan: colors.teal,
  white: colors.text,
  brightBlack: colors.surface2,
  brightRed: colors.red,
  brightGreen: colors.green,
  brightYellow: colors.yellow,
  brightBlue: colors.blue,
  brightMagenta: colors.pink,
  brightCyan: colors.teal,
  brightWhite: colors.text,
});

/** Escape a string as a JS string literal safe inside an inline <script> tag. */
function safeJsString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function buildTerminalHTML(wsUrl: string, displayUrl = wsUrl): string {
  const wsUrlLiteral = safeJsString(wsUrl);
  const displayUrlLiteral = safeJsString(displayUrl);
  return `<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  html, body { width:100%; height:100%; background:${colors.base}; overflow:hidden; }
  #terminal { width:100%; height:100%; }
  .xterm { height:100% !important; }
</style>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@xterm/xterm@5/css/xterm.min.css">
</head>
<body>
<div id="terminal"></div>
<script src="https://cdn.jsdelivr.net/npm/@xterm/xterm@5/lib/xterm.min.js"><\/script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0/lib/addon-fit.min.js"><\/script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-web-links@0/lib/addon-web-links.min.js"><\/script>
<script>
(function() {
  const WS_URL = ${wsUrlLiteral};
  const DISPLAY_URL = ${displayUrlLiteral};
  const RECONNECT_MAX = 30000;
  const RECONNECT_BASE = 1000;
  let reconnectDelay = RECONNECT_BASE;
  let ws = null;
  let reconnectTimer = null;
  let suppressAutoReconnect = false;

  const term = new Terminal({
    fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
    fontSize: 13,
    theme: ${XTERM_THEME},
    cursorBlink: true,
    cursorStyle: 'block',
    scrollback: 5000,
    convertEol: true,
  });

  const fitAddon = new FitAddon.FitAddon();
  const webLinksAddon = new WebLinksAddon.WebLinksAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(webLinksAddon);
  term.open(document.getElementById('terminal'));
  fitAddon.fit();

  // Resize observer
  new ResizeObserver(() => { try { fitAddon.fit(); } catch(err) { console.warn('Fit error:', err); } }).observe(document.getElementById('terminal'));

  function sendStatus(status, error) {
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'status', status, error: error || null }));
  }

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    suppressAutoReconnect = false;
    sendStatus('connecting');
    term.writeln('\\r\\n\\x1b[33mConnecting to ' + DISPLAY_URL + '...\\x1b[0m');

    try {
      ws = new WebSocket(WS_URL);
    } catch(e) {
      sendStatus('error', e.message);
      scheduleReconnect();
      return;
    }

    ws.binaryType = 'arraybuffer';

    ws.onopen = function() {
      reconnectDelay = RECONNECT_BASE;
      sendStatus('connected');
      term.writeln('\\x1b[32mConnected.\\x1b[0m\\r\\n');
      // Send initial resize
      ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    };

    ws.onmessage = function(evt) {
      if (typeof evt.data === 'string') {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'data') {
            term.write(msg.data);
          } else if (msg.type === 'error') {
            const errText = msg.data || 'Remote terminal error';
            term.writeln('\\r\\n\\x1b[31mError: ' + errText + '\\x1b[0m');
            sendStatus('error', errText);
          } else if (msg.type === 'exit') {
            term.writeln('\\r\\n\\x1b[33mShell session exited.\\x1b[0m');
            sendStatus('disconnected');
          }
        } catch(e) {
          term.write(evt.data);
        }
      } else {
        term.write(new Uint8Array(evt.data));
      }
    };

    ws.onerror = function(evt) {
      sendStatus('error', 'WebSocket error');
    };

    ws.onclose = function(evt) {
      if (evt && evt.code === 4001) {
        suppressAutoReconnect = true;
        term.writeln('\\r\\n\\x1b[31mUnauthorized (4001) — check API token in Settings.\\x1b[0m');
        sendStatus('error', 'Unauthorized (4001)');
        return;
      }
      term.writeln('\\r\\n\\x1b[31mDisconnected.\\x1b[0m');
      sendStatus('disconnected');
      if (!suppressAutoReconnect) {
        scheduleReconnect();
      }
    };
  }

  function scheduleReconnect() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(function() {
      reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX);
      connect();
    }, reconnectDelay);
  }

  // Wire terminal input to WebSocket
  term.onData(function(data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', data: data }));
    }
  });

  term.onResize(function(size) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'resize', cols: size.cols, rows: size.rows }));
    }
  });

  function handleRNMessage(e) {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === 'key') {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data: msg.data }));
        }
        term.focus();
      } else if (msg.type === 'disconnect') {
        suppressAutoReconnect = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (ws) ws.close();
        sendStatus('disconnected');
      } else if (msg.type === 'reconnect') {
        reconnectDelay = RECONNECT_BASE;
        connect();
      }
    } catch(err) {
      console.warn('Terminal message parse error:', err);
    }
  }

  // Listen for messages from React Native (document for Android, window for iOS)
  document.addEventListener('message', handleRNMessage);
  window.addEventListener('message', handleRNMessage);

  connect();
})();
<\/script>
</body>
</html>`;
}

export function RemoteTerminal() {
  const webViewRef = useRef<WebView>(null);
  const { status, setStatus } = useTerminalStore();
  const connection = useConnectionStore((s) => s.connection);
  const [ctrlMode, setCtrlMode] = useState(false);

  const wsUrl = useMemo(() => transportWsUrl('', connection), [connection]);
  const displayUrl = useMemo(() => transportWsDisplayUrl('', connection), [connection]);
  const html = useMemo(() => buildTerminalHTML(wsUrl, displayUrl), [wsUrl, displayUrl]);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === 'status') {
        setStatus(msg.status, msg.error);
      }
    } catch {
      // ignore parse errors
    }
  }, [setStatus]);

  const sendKey = useCallback((key: string) => {
    if (ctrlMode && key.length === 1) {
      // Ctrl+<key> = char code 1-26 for a-z
      const code = key.toLowerCase().charCodeAt(0) - 96;
      if (code >= 1 && code <= 26) {
        webViewRef.current?.postMessage(JSON.stringify({ type: 'key', data: String.fromCharCode(code) }));
      }
      setCtrlMode(false);
      return;
    }
    if (key === '') {
      // CTRL toggle
      setCtrlMode(prev => !prev);
      return;
    }
    webViewRef.current?.postMessage(JSON.stringify({ type: 'key', data: key }));
    setCtrlMode(false);
  }, [ctrlMode]);

  const statusColor = status === 'connected' ? colors.green
    : status === 'connecting' ? colors.yellow
    : status === 'error' ? colors.red
    : colors.overlay0;

  const statusText = status === 'connected' ? 'Connected'
    : status === 'connecting' ? 'Connecting...'
    : status === 'error' ? 'Error'
    : 'Disconnected';

  return (
    <View style={styles.container}>
      {/* Status bar */}
      <View style={styles.statusBar}>
        <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
        <Text style={[styles.statusText, { color: statusColor }]}>{statusText}</Text>
        <Text style={styles.hostText} numberOfLines={1}>{displayUrl}</Text>
        <TouchableOpacity
          style={styles.reconnectBtn}
          onPress={() => webViewRef.current?.postMessage(JSON.stringify({ type: 'reconnect' }))}
        >
          <Text style={styles.reconnectText}>↻</Text>
        </TouchableOpacity>
      </View>

      {/* Terminal WebView */}
      <View style={styles.terminalContainer}>
        <WebView
          key={wsUrl}
          ref={webViewRef}
          source={{ html }}
          style={styles.webView}
          originWhitelist={['*']}
          javaScriptEnabled
          onMessage={handleMessage}
          scrollEnabled={false}
          bounces={false}
          overScrollMode="never"
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
          keyboardDisplayRequiresUserAction={false}
        />
      </View>

      {/* Special keys toolbar */}
      <View style={styles.keybar}>
        {SPECIAL_KEYS.map(({ label, key }) => (
          <TouchableOpacity
            key={label}
            style={[
              styles.keyButton,
              label === 'CTRL' && ctrlMode && styles.keyButtonActive,
            ]}
            onPress={() => sendKey(key)}
          >
            <Text style={[
              styles.keyLabel,
              label === 'CTRL' && ctrlMode && styles.keyLabelActive,
            ]}>
              {label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.base,
  },
  statusBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    backgroundColor: colors.mantle,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
    gap: 6,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusText: {
    fontSize: 11,
    fontWeight: '600',
  },
  hostText: {
    flex: 1,
    color: colors.overlay0,
    fontSize: 10,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  reconnectBtn: {
    padding: 4,
  },
  reconnectText: {
    color: colors.subtext0,
    fontSize: 16,
  },
  terminalContainer: {
    flex: 1,
  },
  webView: {
    flex: 1,
    backgroundColor: colors.base,
  },
  keybar: {
    flexDirection: 'row',
    backgroundColor: colors.crust,
    borderTopWidth: 1,
    borderTopColor: colors.surface0,
    paddingHorizontal: 4,
    paddingVertical: 4,
    gap: 3,
    flexWrap: 'wrap',
    justifyContent: 'center',
  },
  keyButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: colors.surface0,
    borderRadius: 4,
    minWidth: 36,
    alignItems: 'center',
  },
  keyButtonActive: {
    backgroundColor: colors.mauve,
  },
  keyLabel: {
    color: colors.text,
    fontSize: 11,
    fontWeight: '600',
  },
  keyLabelActive: {
    color: colors.crust,
  },
});
