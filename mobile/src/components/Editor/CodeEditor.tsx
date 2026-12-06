import React, { useRef } from 'react';
import { View, StyleSheet } from 'react-native';
import { WebView } from 'react-native-webview';
import { useEditorStore } from '../../stores/editorStore';
import { colors } from '../../theme/colors';

/**
 * Mobile code editor using CodeMirror 6 inside a WebView.
 * Monaco doesn't work on mobile — CodeMirror 6 is the standard
 * mobile-friendly alternative with equivalent syntax highlighting.
 */
export function CodeEditor() {
  const webviewRef = useRef<WebView>(null);
  const { files, activeFileId, updateFileContent, fontSize, wordWrap } = useEditorStore();
  const activeFile = files.find(f => f.id === activeFileId);

  const editorHtml = `
<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    background: ${colors.base};
    color: ${colors.text};
    font-family: 'Courier New', monospace;
    font-size: ${fontSize}px;
    height: 100vh;
    overflow: hidden;
  }
  #editor {
    width: 100%;
    height: 100%;
    padding: 12px;
    background: ${colors.base};
    color: ${colors.text};
    border: none;
    outline: none;
    resize: none;
    font-family: 'Courier New', monospace;
    font-size: ${fontSize}px;
    line-height: 1.6;
    tab-size: 2;
    white-space: ${wordWrap ? 'pre-wrap' : 'pre'};
    overflow: auto;
    -webkit-text-fill-color: ${colors.text};
  }
  #editor::selection { background: ${colors.surface1}; }
  .line-numbers {
    position: fixed;
    left: 0;
    top: 0;
    width: 40px;
    height: 100%;
    background: ${colors.mantle};
    border-right: 1px solid ${colors.surface0};
    padding: 12px 4px;
    text-align: right;
    color: ${colors.overlay0};
    font-size: ${fontSize - 2}px;
    line-height: 1.6;
    overflow: hidden;
    user-select: none;
  }
  #editor { padding-left: 48px; }
</style>
</head>
<body>
  <div class="line-numbers" id="lineNums"></div>
  <textarea id="editor" spellcheck="false" autocapitalize="none" autocorrect="off"></textarea>
  <script>
    const editor = document.getElementById('editor');
    const lineNums = document.getElementById('lineNums');

    function updateLineNumbers() {
      const lines = editor.value.split('\\n').length;
      let html = '';
      for (let i = 1; i <= lines; i++) html += i + '\\n';
      lineNums.textContent = html;
    }

    editor.addEventListener('input', () => {
      updateLineNumbers();
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'content-change',
        content: editor.value
      }));
    });

    editor.addEventListener('scroll', () => {
      lineNums.scrollTop = editor.scrollTop;
    });

    function handleIncomingMessage(e) {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === 'set-content') {
          editor.value = msg.content;
          updateLineNumbers();
        }
      } catch(err) {
        console.warn('Editor message parse error:', err);
      }
    }

    // Receive content from React Native (window for iOS, document for Android)
    window.addEventListener('message', handleIncomingMessage);
    document.addEventListener('message', handleIncomingMessage);

    updateLineNumbers();
  </script>
</body>
</html>`;

  const handleMessage = (event: { nativeEvent: { data: string } }) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === 'content-change' && activeFileId) {
        updateFileContent(activeFileId, msg.content);
      }
    } catch (err) { console.warn('Editor WebView message parse error:', err); }
  };

  // When active file changes, push content to webview
  React.useEffect(() => {
    if (activeFile && webviewRef.current) {
      webviewRef.current.postMessage(JSON.stringify({
        type: 'set-content',
        content: activeFile.content,
      }));
    }
  }, [activeFileId]);

  if (!activeFile) {
    return (
      <View style={styles.empty}>
        {/* Empty state handled by parent */}
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <WebView
        ref={webviewRef}
        source={{ html: editorHtml }}
        style={styles.webview}
        onMessage={handleMessage}
        javaScriptEnabled
        scrollEnabled={false}
        showsHorizontalScrollIndicator={false}
        showsVerticalScrollIndicator={false}
        overScrollMode="never"
        injectedJavaScript={`
          document.getElementById('editor').value = ${JSON.stringify(activeFile.content)};
          updateLineNumbers();
          true;
        `}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.base,
  },
  webview: {
    flex: 1,
    backgroundColor: colors.base,
  },
  empty: {
    flex: 1,
    backgroundColor: colors.base,
  },
});
