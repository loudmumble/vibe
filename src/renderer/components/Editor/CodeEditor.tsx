/// <reference types="vite/client" />
import React, { useRef, useCallback, useEffect, useState, useMemo } from 'react';
import Editor, { DiffEditor, OnMount, Monaco, loader } from '@monaco-editor/react';
import * as monacoEditor from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';
import { useEditorStore } from '../../stores/editorStore';

if (typeof self !== 'undefined') {
  (self as unknown as { MonacoEnvironment?: { getWorker: (_moduleId: string, label: string) => Worker } }).MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === 'json') return new jsonWorker();
      if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
      if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
      if (label === 'typescript' || label === 'javascript') return new tsWorker();
      return new editorWorker();
    },
  };
}
loader.config({ monaco: monacoEditor });
import { registerSymbolProviders, extractSymbols } from './symbol-provider';
import { EXTERNAL_FORMATTERS, configureDiagnostics, publishDiagnostics, parseDiagnostics } from './language-features';
import { computeLineChanges } from './git-gutter';
import { parseBlame, findHunkAtLine, buildSingleHunkPatch, type BlameLine } from './git-ops';
import { buildFimPrompt, sliceAroundCursor, cleanCompletion, callActiveAIProvider } from './ai-completion';
import { shellQuote } from '../../utils/shellQuote';
import { InlineEdit } from './InlineEdit';
import { registerLspProviders, lspDiagnosticsToMarkers, type LspCtx, type LspDiagnostic } from './lsp-client';

interface InlineEditState { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; code: string; language: string }
import { useGameStore } from '../../stores/gameStore';
import { useOrchestratorStore, type SessionInfo } from '../../stores/orchestratorStore';
import { VibeIcon } from '../VibeIcon';

type SaveState = 'idle' | 'saving' | 'saved' | 'error';

const CATPPUCCIN_MOCHA_THEME = {
  base: 'vs-dark' as const,
  inherit: true,
  rules: [
    { token: 'comment',           foreground: '6c7086', fontStyle: 'italic' },
    { token: 'comment.line',      foreground: '6c7086', fontStyle: 'italic' },
    { token: 'comment.block',     foreground: '6c7086', fontStyle: 'italic' },
    { token: 'keyword',           foreground: 'cba6f7' },
    { token: 'keyword.control',   foreground: 'cba6f7' },
    { token: 'keyword.operator',  foreground: 'cba6f7' },
    { token: 'string',            foreground: 'a6e3a1' },
    { token: 'string.escape',     foreground: 'fab387' },
    { token: 'number',            foreground: 'fab387' },
    { token: 'regexp',            foreground: 'f38ba8' },
    { token: 'operator',          foreground: 'cba6f7' },
    { token: 'namespace',         foreground: 'f9e2af' },
    { token: 'type',              foreground: 'f9e2af' },
    { token: 'type.identifier',   foreground: 'f9e2af' },
    { token: 'struct',            foreground: 'f9e2af' },
    { token: 'class',             foreground: 'f9e2af' },
    { token: 'interface',         foreground: 'f9e2af' },
    { token: 'enum',              foreground: 'f9e2af' },
    { token: 'function',          foreground: '89b4fa' },
    { token: 'function.call',     foreground: '89b4fa' },
    { token: 'method',            foreground: '89b4fa' },
    { token: 'variable',          foreground: 'cdd6f4' },
    { token: 'variable.predefined', foreground: 'fab387' },
    { token: 'parameter',         foreground: 'fab387' },
    { token: 'property',          foreground: 'cdd6f4' },
    { token: 'attribute.name',    foreground: 'f9e2af' },
    { token: 'attribute.value',   foreground: 'a6e3a1' },
    { token: 'tag',               foreground: 'f38ba8' },
    { token: 'delimiter',         foreground: 'cdd6f4' },
    { token: 'delimiter.bracket', foreground: 'cba6f7' },
    { token: 'punctuation',       foreground: 'cdd6f4' },
    { token: 'constant',          foreground: 'fab387' },
    { token: 'constant.numeric',  foreground: 'fab387' },
    { token: 'storage',           foreground: 'cba6f7' },
  ],
  colors: {
    'editor.background':                  '#1e1e2e',
    'editor.foreground':                  '#cdd6f4',
    'editor.lineHighlightBackground':     '#313244',
    'editor.lineHighlightBorder':         '#00000000',
    'editor.selectionBackground':         '#45475a',
    'editor.inactiveSelectionBackground': '#313244',
    'editorCursor.foreground':            '#f5c2e7',
    'editorLineNumber.foreground':        '#6c7086',
    'editorLineNumber.activeForeground':  '#cdd6f4',
    'editorIndentGuide.background':       '#313244',
    'editorIndentGuide.activeBackground': '#45475a',
    'editorWidget.background':            '#181825',
    'editorSuggestWidget.background':     '#181825',
    'editorSuggestWidget.border':         '#313244',
    'editorSuggestWidget.selectedBackground': '#313244',
    'editorHoverWidget.background':       '#181825',
    'editorHoverWidget.border':           '#313244',
    'input.background':                   '#313244',
    'input.foreground':                   '#cdd6f4',
    'input.border':                       '#45475a',
    'focusBorder':                        '#cba6f7',
    'scrollbarSlider.background':         '#45475a88',
    'scrollbarSlider.hoverBackground':    '#585b7088',
    'minimap.background':                 '#181825',
    'sideBar.background':                 '#181825',
    'activityBar.background':             '#11111b',
    'statusBar.background':               '#181825',
    'tab.activeBackground':               '#1e1e2e',
    'tab.inactiveBackground':             '#181825',
    'titleBar.activeBackground':          '#11111b',
  },
};

const EXPLOIT_SNIPPET = `#!/usr/bin/env python3
from pwn import *

context.update(arch='amd64', os='linux', log_level='info')

TARGET = './' + sys.argv[1] if len(sys.argv) > 1 else './vuln'
p = process(TARGET)

# Offsets
OFFSET = 0

# Gadgets (find with: ROPgadget --binary <binary>)
POP_RDI   = 0x0
RET       = 0x0
BIN_SH    = 0x0
SYSTEM    = 0x0

# Build payload
payload  = b'A' * OFFSET
payload += p64(POP_RDI)
payload += p64(BIN_SH)
payload += p64(RET)      # stack alignment
payload += p64(SYSTEM)

log.info(f'Payload: {payload.hex()}')
p.sendlineafter(b'> ', payload)
p.interactive()`;

const COMMON_SNIPPETS = [
  { label: 'for',      insertText: 'for (let ${1:i} = 0; ${1:i} < ${2:len}; ${1:i}++) {\n\t$0\n}' },
  { label: 'while',    insertText: 'while (${1:cond}) {\n\t$0\n}' },
  { label: 'if',       insertText: 'if (${1:cond}) {\n\t$0\n}' },
  { label: 'func',     insertText: 'function ${1:name}(${2:args}) {\n\t$0\n}' },
  { label: 'afunc',    insertText: 'async function ${1:name}(${2:args}) {\n\t$0\n}' },
  { label: 'class',    insertText: 'class ${1:Name} {\n\tconstructor(${2:args}) {\n\t\t$0\n\t}\n}' },
  { label: 'printf',   insertText: 'printf("${1:%s}\\n", ${2:var});' },
  { label: 'exploit',  insertText: EXPLOIT_SNIPPET },
  { label: 'pwntools', insertText: EXPLOIT_SNIPPET },
];

interface CodeEditorProps {
  /** If provided, render this specific file instead of the active file (for split view) */
  splitFileId?: string;
}

const CodeEditor: React.FC<CodeEditorProps> = ({ splitFileId } = {}) => {
  const editorRef    = useRef<any>(null);
  const monacoRef    = useRef<Monaco | null>(null);
  const [monacoReady, setMonacoReady] = useState(false);
  const completionRef= useRef<any>(null);
  const handleSaveRef = useRef<() => Promise<void>>(async () => {});
  const formatRef = useRef<() => Promise<void>>(async () => {});
  const inlineCompletionRef = useRef<{ dispose(): void } | null>(null);
  const codeLensRef = useRef<{ dispose(): void } | null>(null);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const symbolProviderRef = useRef<{ dispose(): void } | null>(null);
  const lspProviderRef = useRef<{ dispose(): void } | null>(null);
  const lspCtxRef = useRef<LspCtx | null>(null);
  const lspSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [cursorLine, setCursorLine] = useState(1);
  const [headContent, setHeadContent] = useState<string | null>(null);
  const [diffMode, setDiffMode] = useState(false);
  const gutterDecorationsRef = useRef<string[]>([]);
  const gutterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [blameOn, setBlameOn] = useState(false);
  const [blameMap, setBlameMap] = useState<Map<number, BlameLine>>(new Map());
  const hunkRef = useRef<(mode: 'stage' | 'revert') => Promise<void>>(async () => {});
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const inlineEditOpenRef = useRef<() => void>(() => {});
  const aiReviewRef = useRef<() => Promise<void>>(async () => {});
  const aiRefactorRef = useRef<() => void>(() => {});
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string>('');
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string>('');

  const { addFile, updateFileContent, setFileModified, getActiveFile,
          fontSize, tabSize, wordWrap, minimap, lineNumbers, autocompleteEnabled,
          aiActionsEnabled, lspCompletionsEnabled,
          stickyScroll, indentGuides, renderWhitespace, autoSaveMode, autoSaveDelayMs,
          userSnippets, formatOnSave, lspServersEnabled } = useEditorStore();
  const { incrementAction } = useGameStore();
  const orchSessions = useOrchestratorStore(s => s.sessions);

  const splitFile = splitFileId ? useEditorStore.getState().files.find(f => f.id === splitFileId) : undefined;
  const activeFile = splitFile ?? getActiveFile();

  // Breadcrumb: file path + the symbol enclosing the cursor (Phase 2 / C4).
  const fileSymbols = useMemo(
    () => (activeFile && !activeFile.binaryInfo ? extractSymbols(activeFile.content, activeFile.language) : []),
    [activeFile?.content, activeFile?.language, activeFile?.binaryInfo],
  );
  const enclosingSymbol = useMemo(
    () => [...fileSymbols].reverse().find(s => s.line <= cursorLine),
    [fileSymbols, cursorLine],
  );

  useEffect(() => () => { symbolProviderRef.current?.dispose(); symbolProviderRef.current = null; }, []);

  // ─── Real LSP (roadmap L1) ────────────────────────────────────────────────
  // Keep the active-file context current for the (singleton) LSP providers.
  useEffect(() => {
    lspCtxRef.current = (activeFile && !activeFile.binaryInfo && activeFile.path)
      ? { language: activeFile.language, absPath: activeFile.path }
      : null;
  }, [activeFile?.path, activeFile?.language, activeFile?.binaryInfo]);

  // Register LSP-backed Monaco providers when enabled (disposed when off).
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco || !monacoReady) return;
    lspProviderRef.current?.dispose();
    lspProviderRef.current = null;
    if (!lspServersEnabled) return;
    lspProviderRef.current = registerLspProviders(monaco, () => lspCtxRef.current);
    return () => { lspProviderRef.current?.dispose(); lspProviderRef.current = null; };
  }, [lspServersEnabled, monacoReady]);

  // Ensure a server is running + sync the document (debounced) when enabled.
  useEffect(() => {
    if (!lspServersEnabled || !activeFile || activeFile.binaryInfo || !activeFile.path) return;
    const { language, path: absPath, content } = activeFile;
    if (lspSyncTimerRef.current) clearTimeout(lspSyncTimerRef.current);
    lspSyncTimerRef.current = setTimeout(async () => {
      const e = await window.electronAPI.lspEnsure(language, absPath);
      if (e.ok) await window.electronAPI.lspSync(language, absPath, content);
    }, 250);
    return () => { if (lspSyncTimerRef.current) clearTimeout(lspSyncTimerRef.current); };
  }, [lspServersEnabled, activeFile?.path, activeFile?.content, activeFile?.language, activeFile?.binaryInfo]);

  // Apply LSP diagnostics (squiggles) for the active file.
  useEffect(() => {
    const off = window.electronAPI.onLspDiagnostics((data) => {
      const monaco = monacoRef.current;
      const ed = editorRef.current;
      if (!monaco || !ed) return;
      const model = ed.getModel();
      if (!model) return;
      const diagPath = decodeURIComponent(data.uri.replace(/^file:\/\//, ''));
      if (!lspCtxRef.current || diagPath !== lspCtxRef.current.absPath) return;
      monaco.editor.setModelMarkers(model, 'lsp', lspDiagnosticsToMarkers(monaco, (data.diagnostics as LspDiagnostic[]) || []));
    });
    return off;
  }, []);

  // Phase 4: fetch the file's HEAD content (powers the diff view + gutter).
  useEffect(() => {
    setDiffMode(false);
    if (!activeFile || !activeFile.path || activeFile.binaryInfo) { setHeadContent(null); return; }
    let cancelled = false;
    window.electronAPI.gitFileAtHead(activeFile.path)
      .then(r => { if (!cancelled) setHeadContent(r.success && r.content !== undefined ? r.content : null); })
      .catch(() => { if (!cancelled) setHeadContent(null); });
    return () => { cancelled = true; };
  }, [activeFile?.path, activeFile?.binaryInfo]);

  // Phase 4 / G1: gutter decorations from HEAD-vs-buffer line diff (debounced).
  useEffect(() => {
    const ed = editorRef.current;
    const monaco = monacoRef.current;
    if (!ed || !monaco || !monacoReady) return;
    if (gutterTimerRef.current) clearTimeout(gutterTimerRef.current);
    gutterTimerRef.current = setTimeout(() => {
      if (headContent === null || !activeFile || activeFile.binaryInfo) {
        gutterDecorationsRef.current = ed.deltaDecorations(gutterDecorationsRef.current, []);
        return;
      }
      const changes = computeLineChanges(headContent, activeFile.content);
      const decos: Array<{ range: InstanceType<Monaco['Range']>; options: { linesDecorationsClassName: string } }> = [];
      for (const ln of changes.added) decos.push({ range: new monaco.Range(ln, 1, ln, 1), options: { linesDecorationsClassName: 'vibe-gutter-add' } });
      for (const ln of changes.modified) decos.push({ range: new monaco.Range(ln, 1, ln, 1), options: { linesDecorationsClassName: 'vibe-gutter-modify' } });
      for (const ln of changes.deleted) decos.push({ range: new monaco.Range(ln, 1, ln, 1), options: { linesDecorationsClassName: 'vibe-gutter-delete' } });
      gutterDecorationsRef.current = ed.deltaDecorations(gutterDecorationsRef.current, decos);
    }, 300);
    return () => { if (gutterTimerRef.current) clearTimeout(gutterTimerRef.current); };
  }, [headContent, activeFile?.content, activeFile?.id, activeFile?.binaryInfo, monacoReady]);

  // Phase 5 / G2: fetch blame when toggled on.
  useEffect(() => {
    if (!blameOn || !activeFile?.path || activeFile.binaryInfo) { setBlameMap(new Map()); return; }
    let cancelled = false;
    window.electronAPI.gitBlame(activeFile.path)
      .then(r => { if (!cancelled) setBlameMap(r.success && r.blame ? parseBlame(r.blame) : new Map()); })
      .catch(() => { if (!cancelled) setBlameMap(new Map()); });
    return () => { cancelled = true; };
  }, [blameOn, activeFile?.path, activeFile?.binaryInfo]);

  // Phase 5 / G3: stage or revert the hunk at the cursor, using git's own diff hunks.
  const stageOrRevertHunk = useCallback(async (mode: 'stage' | 'revert'): Promise<void> => {
    const ed = editorRef.current;
    if (!ed || !activeFile || !activeFile.path || activeFile.binaryInfo) return;
    // Hunk staging operates on SAVED changes — persist the buffer first.
    await useEditorStore.getState().saveFile(activeFile.id);
    const dr = await window.electronAPI.gitDiffFile(activeFile.path);
    if (!dr.success || !dr.diff) return;
    const line = ed.getPosition()?.lineNumber ?? 1;
    const idx = findHunkAtLine(dr.diff, line);
    if (idx < 0) return;
    const patch = buildSingleHunkPatch(dr.diff, idx);
    if (!patch) return;
    const r = await window.electronAPI.gitApplyPatch(activeFile.path, patch, mode);
    if (!r.success) return;
    if (mode === 'revert') {
      const rr = await window.electronAPI.readFile(activeFile.path);
      if (rr.success && rr.content !== undefined) {
        useEditorStore.getState().updateFileContent(activeFile.id, rr.content);
        useEditorStore.getState().setFileModified(activeFile.id, false);
      }
    }
    // Refresh HEAD content so the gutter reflects the new state.
    const hr = await window.electronAPI.gitFileAtHead(activeFile.path);
    setHeadContent(hr.success && hr.content !== undefined ? hr.content : null);
  }, [activeFile]);

  useEffect(() => { hunkRef.current = stageOrRevertHunk; }, [stageOrRevertHunk]);

  // Phase 9 / A3: AI review the file → structured diagnostics as squiggles.
  const aiReviewFile = useCallback(async (): Promise<void> => {
    const ed = editorRef.current;
    const monaco = monacoRef.current;
    if (!ed || !monaco || !activeFile || activeFile.binaryInfo) return;
    const model = ed.getModel();
    if (!model) return;
    setReviewing(true);
    setReviewError('');
    try {
      const prompt = `Review this ${activeFile.language} code for bugs, errors, and risky patterns. Respond with ONLY a JSON array of {"line": <number>, "severity": "error"|"warning"|"info", "message": <string>}. Use [] if there are no issues.\n\nCode:\n${activeFile.content}`;
      const r = await callActiveAIProvider([{ role: 'user', content: prompt }], { temperature: 0.1, maxTokens: 1024 });
      if (!r.success || !r.text) {
        setReviewError(r.error || 'AI review failed — active provider returned no response');
        setTimeout(() => setReviewError(''), 5000);
        return;
      }
      const diags = parseDiagnostics(r.text);
      publishDiagnostics(monaco, model, diags, 'vibe-ai');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'AI review failed';
      setReviewError(msg);
      setTimeout(() => setReviewError(''), 5000);
    } finally {
      setReviewing(false);
    }
  }, [activeFile]);

  // Phase 9 / A4: AI refactor the WHOLE file (reuses the Ctrl+K diff-preview modal).
  const aiRefactorFile = useCallback((): void => {
    const ed = editorRef.current;
    if (!ed || !activeFile || activeFile.binaryInfo) return;
    const full = ed.getModel()?.getFullModelRange();
    if (!full) return;
    setInlineEdit({
      range: { startLineNumber: full.startLineNumber, startColumn: full.startColumn, endLineNumber: full.endLineNumber, endColumn: full.endColumn },
      code: activeFile.content,
      language: activeFile.language,
    });
  }, [activeFile]);

  useEffect(() => { aiReviewRef.current = aiReviewFile; }, [aiReviewFile]);
  useEffect(() => { aiRefactorRef.current = aiRefactorFile; }, [aiRefactorFile]);

  // Phase 8 / A2: open the AI quick-edit modal over the current selection.
  useEffect(() => {
    inlineEditOpenRef.current = () => {
      const ed = editorRef.current;
      if (!ed || !activeFile || activeFile.binaryInfo) return;
      const sel = ed.getSelection();
      const model = ed.getModel();
      if (!sel || !model) return;
      const code = model.getValueInRange(sel);
      if (!code.trim()) return;
      setInlineEdit({
        range: { startLineNumber: sel.startLineNumber, startColumn: sel.startColumn, endLineNumber: sel.endLineNumber, endColumn: sel.endColumn },
        code,
        language: activeFile.language,
      });
    };
  }, [activeFile]);

  // Phase 3 / C1: format the active file (external formatter for py/go/rust/c/cpp,
  // Monaco's built-in formatter otherwise). Cursor-preserving.
  const formatActiveFile = useCallback(async (): Promise<void> => {
    const ed = editorRef.current;
    if (!ed || !activeFile || activeFile.binaryInfo) return;
    const extFmt = EXTERNAL_FORMATTERS[activeFile.language];
    if (extFmt && activeFile.path) {
      try {
        const rawExt = activeFile.path.split('.').pop() || 'txt';
        const ext = rawExt.replace(/[^a-zA-Z0-9_-]/g, '') || 'txt';
        const tmp = `/tmp/vibe-fmt-${Date.now()}.${ext}`;
        const original = ed.getValue();
        await window.electronAPI.writeFile(tmp, original);
        await window.electronAPI.execute(extFmt(tmp), '/tmp');
        const back = await window.electronAPI.readFile(tmp);
        void window.electronAPI.execute(`rm -f ${shellQuote(tmp)}`, '/tmp');
        if (back.success && back.content !== undefined && back.content !== original) {
          const pos = ed.getPosition();
          const model = ed.getModel();
          if (model) ed.executeEdits('format', [{ range: model.getFullModelRange(), text: back.content }]);
          if (pos) ed.setPosition(pos);
        }
        return;
      } catch { /* fall through to Monaco built-in */ }
    }
    await ed.getAction('editor.action.formatDocument')?.run();
  }, [activeFile]);

  const handleSave = useCallback(async () => {
    if (!activeFile) return;
    if (activeFile.binaryInfo || /\.(png|jpe?g|webp|gif|bmp|avif|svg|mp4|webm|mov|mkv|avi)$/i.test(activeFile.path)) {
      setSaveError('Media and binary files cannot be saved from the text editor.');
      setSaveState('error');
      setTimeout(() => setSaveState('idle'), 3000);
      return;
    }
    setSaveState('saving');
    try {
      let targetPath = activeFile.path;
      const isNewPath = !targetPath;
      if (isNewPath) {
        const dlg = await window.electronAPI.saveFileDialog({ defaultPath: activeFile.name || 'Untitled' });
        if (dlg.canceled || !dlg.filePath) {
          setSaveState('idle');
          return;
        }
        targetPath = dlg.filePath;
      }
      if (formatOnSave && !isNewPath) { try { await formatActiveFile(); } catch { /* save unformatted */ } }
      const content = editorRef.current?.getValue() ?? activeFile.content;
      const r = await window.electronAPI.writeFile(targetPath, content);
      if (r.success) {
        if (isNewPath) {
          useEditorStore.getState().updateFilePath(activeFile.id, targetPath);
        } else {
          setFileModified(activeFile.id, false);
        }
        setSaveState('saved');
        setSaveError('');
        incrementAction('codeWritten');
        setTimeout(() => setSaveState('idle'), 1500);
      } else {
        setSaveError(r.error ?? 'Unknown error');
        setSaveState('error');
        setTimeout(() => setSaveState('idle'), 3000);
      }
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Save failed');
      setSaveState('error');
      setTimeout(() => setSaveState('idle'), 3000);
    }
  }, [activeFile, setFileModified, incrementAction, formatOnSave, formatActiveFile]);

  useEffect(() => {
    handleSaveRef.current = handleSave;
  }, [handleSave]);

  useEffect(() => {
    formatRef.current = formatActiveFile;
  }, [formatActiveFile]);

  const handleMount: OnMount = useCallback((editor, monaco) => {
    editorRef.current  = editor;
    monacoRef.current  = monaco;
    setMonacoReady(true);
    const getCurrentFile = () =>
      splitFileId
        ? useEditorStore.getState().files.find(f => f.id === splitFileId)
        : useEditorStore.getState().getActiveFile();
    monaco.editor.defineTheme('vibe-dark', CATPPUCCIN_MOCHA_THEME);
    monaco.editor.setTheme('vibe-dark');
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      void handleSaveRef.current();
    });
    // Auto-save (onFocusChange): save the active file when the editor loses focus.
    editor.onDidBlurEditorText(() => {
      if (useEditorStore.getState().autoSaveMode === 'onFocusChange') {
        const id = useEditorStore.getState().activeFileId;
        if (id) void useEditorStore.getState().saveFile(id);
      }
    });
    // Symbol + rename providers (powers Ctrl+Shift+O go-to-symbol, breadcrumbs, F2 rename).
    symbolProviderRef.current?.dispose();
    symbolProviderRef.current = registerSymbolProviders(monaco);
    // Tune built-in diagnostics (real syntax squiggles, no single-file semantic noise).
    configureDiagnostics(monaco);
    // Format Document (Alt+Shift+F).
    editor.addAction({
      id: 'vibe.format',
      label: 'Format Document',
      keybindings: [monaco.KeyMod.Alt | monaco.KeyMod.Shift | monaco.KeyCode.KeyF],
      run: () => { void formatRef.current(); },
    });
    // Git hunk actions (Phase 5 / G3) — operate on the hunk at the cursor.
    editor.addAction({
      id: 'vibe.aiEdit',
      label: 'AI Edit Selection (Ctrl+K)',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK],
      contextMenuGroupId: 'navigation', contextMenuOrder: 0,
      run: () => { inlineEditOpenRef.current(); },
    });
    editor.addAction({
      id: 'vibe.aiReview',
      label: 'AI: Review File for Issues',
      contextMenuGroupId: 'navigation', contextMenuOrder: 1,
      run: () => { void aiReviewRef.current(); },
    });
    editor.addAction({
      id: 'vibe.aiRefactor',
      label: 'AI: Refactor File…',
      contextMenuGroupId: 'navigation', contextMenuOrder: 2,
      run: () => { aiRefactorRef.current(); },
    });
    editor.addAction({
      id: 'vibe.stageHunk',
      label: 'Git: Stage Hunk at Cursor',
      contextMenuGroupId: 'git', contextMenuOrder: 1,
      run: () => { void hunkRef.current('stage'); },
    });
    editor.addAction({
      id: 'vibe.revertHunk',
      label: 'Git: Revert Hunk at Cursor',
      contextMenuGroupId: 'git', contextMenuOrder: 2,
      run: () => { void hunkRef.current('revert'); },
    });
    // Track cursor line for the breadcrumb bar.
    editor.onDidChangeCursorPosition((e) => setCursorLine(e.position.lineNumber));
    // Register code lens action commands for future IPC integration
    monaco.editor.registerCommand('vibe.runInTerminal', (_accessor, ...args) => {
      const filePath = typeof args[0] === 'string' ? args[0] : '';
      window.dispatchEvent(new CustomEvent('vibe:run-in-terminal', { detail: { filePath } }));
    });
    monaco.editor.registerCommand('vibe.debugFunction', (_accessor, ...args) => {
      const filePath = typeof args[0] === 'string' ? args[0] : '';
      const funcName = typeof args[1] === 'string' ? args[1] : '';
      window.dispatchEvent(new CustomEvent('vibe:debug-function', { detail: { filePath, funcName } }));
    });
    // "Ask Agent" right-click context menu action
    // AI Actions Context Menu
    if (aiActionsEnabled) {
      editor.addAction({
        id: 'vibe.analyzeCode',
        label: '\uD83E\uDDE0 Analyze Codeblock',
        contextMenuGroupId: '1_modification',
        contextMenuOrder: 1,
        run: (ed) => {
          const selection = ed.getSelection();
          if (!selection) return;
          const text = ed.getModel()?.getValueInRange(selection) ?? '';
          if (!text.trim()) return;
          const curFile = getCurrentFile();
          useOrchestratorStore.getState().sendMessage(
            `Please analyze this code block from \`${curFile?.path}\`:\n\n\`\`\`${curFile?.language}\n${text}\n\`\`\``
          );
        },
      });

      editor.addAction({
        id: 'vibe.modifyCode',
        label: '\u26A1 Agentic Modification',
        contextMenuGroupId: '1_modification',
        contextMenuOrder: 2,
        run: (ed) => {
          const selection = ed.getSelection();
          if (!selection) return;
          const text = ed.getModel()?.getValueInRange(selection) ?? '';
          if (!text.trim()) return;
          const curFile = getCurrentFile();
          useOrchestratorStore.getState().sendMessage(
            `I want to modify this code block in \`${curFile?.path}\`. Please suggest improvements or changes:\n\n\`\`\`${curFile?.language}\n${text}\n\`\`\``
          );
        },
      });

      editor.addAction({
        id: 'vibe.refactorCode',
        label: '\u2699\uFE0F Refactor Selection',
        contextMenuGroupId: '1_modification',
        contextMenuOrder: 3,
        run: (ed) => {
          const selection = ed.getSelection();
          if (!selection) return;
          const text = ed.getModel()?.getValueInRange(selection) ?? '';
          if (!text.trim()) return;
          const curFile = getCurrentFile();
          useOrchestratorStore.getState().sendMessage(
            `Please refactor this code block for better readability and performance:\n\n\`\`\`${curFile?.language}\n${text}\n\`\`\``
          );
        },
      });

      // ═══════════════════════════════════════════════════════════════════════════
      // MENTOR MODE SUBMENU (Group 3)
      // ═══════════════════════════════════════════════════════════════════════════

      // Mentor → Understand: Send to Code Explainer
      editor.addAction({
        id: 'vibe.mentor.understand',
        label: '\uD83E\uDD13 Mentor: Understand Code',
        contextMenuGroupId: '3_mentor_submenu',
        contextMenuOrder: 1,
        run: (ed) => {
          const selection = ed.getSelection();
          const text = selection ? ed.getModel()?.getValueInRange(selection) ?? '' : '';
          const curFile = getCurrentFile();
          if (!text.trim()) {
            // If no selection, use entire file
            const fullText = ed.getModel()?.getValue() ?? '';
            if (!fullText.trim()) return;
            useOrchestratorStore.getState().sendMessage(
              `🎓 **UNDERSTAND MODE** - Explain this entire file:\n\n\`\`\`${curFile?.language || 'text'}\n${fullText}\n\`\`\`\n\nPlease explain:\n1. What this code does (high-level summary)\n2. Key concepts and patterns used\n3. How the pieces fit together\n4. Potential improvements or concerns`
            );
          } else {
            useOrchestratorStore.getState().sendMessage(
              `🎓 **UNDERSTAND MODE** - Explain this code block:\n\n\`\`\`${curFile?.language || 'text'}\n${text}\n\`\`\`\n\nFor a ${localStorage.getItem('mentor_level') || 'intermediate'} developer, explain:\n1. What this code does\n2. Key concepts demonstrated\n3. Why it's written this way\n4. Common variations or alternatives`
            );
          }
          window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
        },
      });

      // Mentor → Build: Generate Scaffolding
      editor.addAction({
        id: 'vibe.mentor.build',
        label: '\uD83C\uDFD7\uFE0F Mentor: Build Scaffold',
        contextMenuGroupId: '3_mentor_submenu',
        contextMenuOrder: 2,
        run: (ed) => {
          const selection = ed.getSelection();
          const text = selection ? ed.getModel()?.getValueInRange(selection) ?? '' : '';
          const language = getCurrentFile()?.language || 'typescript';

          if (text.trim()) {
            // Wrap selected code with scaffolding
            useOrchestratorStore.getState().sendMessage(
              `🎓 **BUILD MODE** - Create educational scaffolding for this code:\n\n\`\`\`${language}\n${text}\n\`\`\`\n\nPlease:\n1. Identify the programming patterns used\n2. Provide a template version with detailed comments explaining WHY\n3. Show common variations and extensions\n4. List potential pitfalls to avoid\n5. Suggest improvements for a ${localStorage.getItem('mentor_level') || 'intermediate'} developer`
            );
          } else {
            // Offer scaffolding options
            useOrchestratorStore.getState().sendMessage(
              `🎓 **BUILD MODE** - Generate code scaffolding\n\nLanguage: ${language}\n\nI can create educational templates for:\n- Control Flow: if/else, for/while loops, switch statements\n- Functions: declarations, async/await, error handling\n- Data: objects, arrays, maps, sets\n- Classes: OOP patterns, inheritance\n- Networking: HTTP clients, API integration\n- Concurrency: goroutines, async patterns\n- Testing: unit tests, mocks\n- Security: input validation, sanitization\n\nWhat would you like me to help you build? Or describe a specific pattern you want to learn.`
            );
          }
          window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
        },
      });

      // Mentor → Optimize: Generate Alternatives
      editor.addAction({
        id: 'vibe.mentor.optimize',
        label: '\u26A1 Mentor: Optimize / Alternatives',
        contextMenuGroupId: '3_mentor_submenu',
        contextMenuOrder: 3,
        run: (ed) => {
          const selection = ed.getSelection();
          if (!selection) return;
          const text = ed.getModel()?.getValueInRange(selection) ?? '';
          if (!text.trim()) return;
          const language = getCurrentFile()?.language || 'typescript';

          useOrchestratorStore.getState().sendMessage(
            `🎓 **OPTIMIZE MODE** - Generate alternative implementations\n\n\`\`\`${language}\n${text}\n\`\`\`\n\nPlease provide:\n\n## A) Same Output, Better Implementation\n[More efficient, readable, or idiomatic version that produces identical results]\n\n## B) Enhanced Functionality\n[Version with additional features while preserving core behavior]\n\n## C) Security & Performance Optimized\n[Version hardened against vulnerabilities and optimized for performance]\n\nFor each alternative:\n1. Explain the improvements made\n2. Show the code with comments\n3. Note any trade-offs\n4. Suggest when to use each approach`
          );
          window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
        },
      });

      // Mentor → Explain Line by Line
      editor.addAction({
        id: 'vibe.mentor.lineByLine',
        label: '\uD83D\uDCDA Mentor: Line-by-Line Explanation',
        contextMenuGroupId: '3_mentor_submenu',
        contextMenuOrder: 4,
        run: (ed) => {
          const selection = ed.getSelection();
          const text = selection ? ed.getModel()?.getValueInRange(selection) ?? '' : '';
          if (!text.trim()) return;
          const language = getCurrentFile()?.language || 'typescript';

          useOrchestratorStore.getState().sendMessage(
            `🎓 **LINE-BY-LINE MODE** - Explain each line:\n\n\`\`\`${language}\n${text}\n\`\`\`\n\nPlease explain EACH line individually:\n1. What the line does\n2. Why it's written this way\n3. What would happen if it was different\n4. Any gotchas or hidden behaviors\n\nFormat as a numbered list matching the code lines.`
          );
          window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
        },
      });

      // Mentor → Debug with Mentor
      editor.addAction({
        id: 'vibe.mentor.debug',
        label: '\uD83D\uDD27 Mentor: Debug This',
        contextMenuGroupId: '3_mentor_submenu',
        contextMenuOrder: 5,
        run: (ed) => {
          const selection = ed.getSelection();
          const text = selection ? ed.getModel()?.getValueInRange(selection) ?? '' : '';
          if (!text.trim()) return;
          const language = getCurrentFile()?.language || 'typescript';

          useOrchestratorStore.getState().sendMessage(
            `🎓 **DEBUG MODE** - Help me understand what's wrong:\n\n\`\`\`${language}\n${text}\n\`\`\`\n\nAs my mentor, help me:\n1. Identify any bugs or issues\n2. Explain WHY these are problems\n3. Show me how to fix them properly\n4. Teach me how to avoid similar bugs\n\nRemember: I want to understand, not just get the answer.`
          );
          window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
        },
      });

      // Mentor → Best Practices Check
      editor.addAction({
        id: 'vibe.mentor.bestPractices',
        label: '\u2705 Mentor: Best Practices Check',
        contextMenuGroupId: '3_mentor_submenu',
        contextMenuOrder: 6,
        run: (ed) => {
          const selection = ed.getSelection();
          const text = selection ? ed.getModel()?.getValueInRange(selection) ?? '' : '';
          if (!text.trim()) return;
          const language = getCurrentFile()?.language || 'typescript';

          useOrchestratorStore.getState().sendMessage(
            `🎓 **BEST PRACTICES CHECK** - Review for quality:\n\n\`\`\`${language}\n${text}\n\`\`\`\n\nReview against ${localStorage.getItem('mentor_level') || 'industry'} best practices:\n\n## Code Quality\n- Naming conventions\n- Function/variable naming clarity\n- Code organization\n- Comment quality\n\n## Security\n- Input validation\n- Error handling\n- Potential vulnerabilities\n- Authentication/authorization\n\n## Performance\n- Time/space complexity\n- Unnecessary operations\n- Memory usage\n- Caching opportunities\n\n## Maintainability\n- Testability\n- Documentation\n- Modularity\n- Future extensibility`
          );
          window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
        },
      });

      // ═══════════════════════════════════════════════════════════════════════════
      // BUILDING BLOCKS QUICK INSERT (Group 4)
      // ═══════════════════════════════════════════════════════════════════════════

      const insertSnippet = (ed: any, snippet: string, _label: string) => {
        const selection = ed.getSelection();
        if (selection) {
          ed.executeEdits('building-block', [{ range: selection, text: snippet, forceMoveMarkers: true }]);
        }
      };

      // Control Flow Blocks
      editor.addAction({
        id: 'vibe.block.ifelse',
        label: '\uD83E\uDD14 Insert: If/Else Block',
        contextMenuGroupId: '4_building_blocks',
        contextMenuOrder: 1,
        run: (ed) => insertSnippet(ed, 'if (condition) {\n  // TODO: implement\n} else {\n  // TODO: implement\n}', 'If/Else'),
      });

      editor.addAction({
        id: 'vibe.block.forloop',
        label: '\uD83D\uDD01 Insert: For Loop',
        contextMenuGroupId: '4_building_blocks',
        contextMenuOrder: 2,
        run: (ed) => insertSnippet(ed, 'for (let i = 0; i < array.length; i++) {\n  const item = array[i];\n  // TODO: process item\n}', 'For Loop'),
      });

      editor.addAction({
        id: 'vibe.block.whileloop',
        label: '\uD83D\uDD04 Insert: While Loop',
        contextMenuGroupId: '4_building_blocks',
        contextMenuOrder: 3,
        run: (ed) => insertSnippet(ed, 'while (condition) {\n  // TODO: implement loop body\n  // Remember to update condition!\n}', 'While Loop'),
      });

      // Function Blocks
      editor.addAction({
        id: 'vibe.block.function',
        label: '\u26A1 Insert: Function',
        contextMenuGroupId: '4_building_blocks',
        contextMenuOrder: 10,
        run: (ed) => insertSnippet(ed, '/**\n * TODO: Add function description\n * @param {type} paramName - Description\n * @returns {type} Description\n */\nfunction functionName(params) {\n  // TODO: implement\n  return result;\n}', 'Function'),
      });

      editor.addAction({
        id: 'vibe.block.asyncfunction',
        label: '\uD83C\uDF10 Insert: Async Function',
        contextMenuGroupId: '4_building_blocks',
        contextMenuOrder: 11,
        run: (ed) => insertSnippet(ed, '/**\n * Async function with error handling\n * @param {type} params - Description\n * @returns {Promise<type>} Description\n */\nasync function asyncFunction(params) {\n  try {\n    // TODO: implement async logic\n    return result;\n  } catch (error) {\n    console.error("Error in asyncFunction:", error);\n    throw error;\n  }\n}', 'Async Function'),
      });

      // Error Handling
      editor.addAction({
        id: 'vibe.block.trycatch',
        label: '\uD83D\uDEA7 Insert: Try/Catch',
        contextMenuGroupId: '4_building_blocks',
        contextMenuOrder: 20,
        run: (ed) => insertSnippet(ed, 'try {\n  // TODO: implement risky code\n} catch (error) {\n  console.error("Error occurred:", error);\n  // TODO: handle error\n} finally {\n  // TODO: cleanup (optional)\n}', 'Try/Catch'),
      });

      // Class Structure
      editor.addAction({
        id: 'vibe.block.class',
        label: '\uD83D\uDCBE Insert: Class',
        contextMenuGroupId: '4_building_blocks',
        contextMenuOrder: 30,
        run: (ed) => insertSnippet(ed, '/**\n * TODO: Add class description\n */\nclass ClassName {\n  constructor(params) {\n    // TODO: initialize properties\n  }\n\n  /**\n   * TODO: Add method description\n   */\n  methodName() {\n    // TODO: implement\n  }\n}', 'Class'),
      });

      // Testing
      editor.addAction({
        id: 'vibe.block.test',
        label: '\u2705 Insert: Test Block',
        contextMenuGroupId: '4_building_blocks',
        contextMenuOrder: 40,
        run: (ed) => insertSnippet(ed, 'describe("Feature/Function", () => {\n  it("should handle expected case", () => {\n    // Arrange\n    const input = /* setup */;\n    \n    // Act\n    const result = functionUnderTest(input);\n    \n    // Assert\n    expect(result).toEqual(expected);\n  });\n\n  it("should handle edge case", () => {\n    // TODO: add edge case test\n  });\n});', 'Test'),
      });
    }

    // Standard IDE Actions in Context Menu
    editor.addAction({
      id: 'vibe.find',
      label: '\uD83D\uDD0D Find...',
      contextMenuGroupId: '9_cutcopypaste',
      contextMenuOrder: 4,
      run: (ed) => ed.getAction('actions.find')?.run(),
    });

    editor.addAction({
      id: 'vibe.replace',
      label: '\uD83D\uDD04 Replace...',
      contextMenuGroupId: '9_cutcopypaste',
      contextMenuOrder: 5,
      run: (ed) => ed.getAction('editor.action.startFindReplaceAction')?.run(),
    });

    editor.addAction({
      id: 'vibe.goToLine',
      label: '\u27A1 Go to Line...',
      contextMenuGroupId: '9_cutcopypaste',
      contextMenuOrder: 6,
      run: (ed) => ed.getAction('editor.action.gotoLine')?.run(),
    });

    editor.addAction({
      id: 'vibe.createTicket',
      label: '\uD83D\uDCCB Create Ticket from Selection',
      contextMenuGroupId: '5_ticket',
      contextMenuOrder: 1,
      run: async (ed) => {
        const selection = ed.getSelection();
        if (!selection) return;
        const text = ed.getModel()?.getValueInRange(selection) ?? '';
        if (!text.trim()) return;
        const curFile = getCurrentFile();
        const title = text.split('\n')[0].slice(0, 80) || 'Task from editor selection';
        try {
          await window.electronAPI.ticketCreate({
            title,
            description: `Selected code from ${curFile?.path || 'editor'}:\n\n\`\`\`${curFile?.language || 'text'}\n${text}\n\`\`\``,
            priority: 3,
          });
        } catch (err) {
          console.error('Failed to create ticket:', err);
        }
      },
    });

    editor.addAction({
      id: 'vibe.explainSelection',
      label: '\u2753 Explain Selection',
      contextMenuGroupId: '5_ticket',
      contextMenuOrder: 2,
      run: (ed) => {
        const selection = ed.getSelection();
        if (!selection) return;
        const text = ed.getModel()?.getValueInRange(selection) ?? '';
        if (!text.trim()) return;
        const curFile = getCurrentFile();
        useOrchestratorStore.getState().sendMessage(
          `Explain this code from \`${curFile?.path}\`:\n\n\`\`\`${curFile?.language}\n${text}\n\`\`\``
        );
        window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
      },
    });
  }, [splitFileId, aiActionsEnabled]);

  // Update editor options when settings change
  useEffect(() => {
    editorRef.current?.updateOptions({
      fontSize, tabSize, wordWrap: wordWrap ? 'on' : 'off',
      minimap: { enabled: minimap },
      lineNumbers: lineNumbers ? 'on' : 'off',
    });
  }, [fontSize, tabSize, wordWrap, minimap, lineNumbers]);

  // Listen for global keybinding events dispatched from useKeybindings
  useEffect(() => {
    const handleGotoLine = () => {
      const editor = editorRef.current;
      if (editor) {
        editor.focus();
        editor.getAction('editor.action.gotoLine')?.run();
      }
    };
    document.addEventListener('vibe:goto-line', handleGotoLine);
    return () => document.removeEventListener('vibe:goto-line', handleGotoLine);
  }, []);

  // Listen for Electron menu:save forwarded from App.tsx so format-on-save runs
  useEffect(() => {
    if (splitFileId) return;
    const handleEditorSave = (e: Event) => {
      if (!editorRef.current) return;
      e.preventDefault();
      void handleSaveRef.current();
    };
    window.addEventListener('vibe:editor-save', handleEditorSave);
    return () => window.removeEventListener('vibe:editor-save', handleEditorSave);
  }, [splitFileId]);

  // Register/deregister autocomplete
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco || !monacoReady) return;
    if (completionRef.current) { completionRef.current.dispose(); completionRef.current = null; }
    if (!autocompleteEnabled) return;

    completionRef.current = monaco.languages.registerCompletionItemProvider('*', {
      provideCompletionItems: (model, position) => {
        const word = model.getWordUntilPosition(position);
        const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber,
                        startColumn: word.startColumn, endColumn: word.endColumn };
        const lang = model.getLanguageId();
        const builtin = COMMON_SNIPPETS.map(s => ({
          label: s.label,
          kind: monaco.languages.CompletionItemKind.Snippet,
          insertText: s.insertText,
          insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          documentation: s.label === 'exploit' || s.label === 'pwntools' ? 'pwntools exploit template' : `${s.label} snippet`,
          range,
        }));
        // User-defined snippets (P5) — filtered to the current language when one is set.
        const user = userSnippets
          .filter(s => !s.language || s.language === lang)
          .map(s => ({
            label: s.prefix || s.label,
            detail: s.label,
            kind: monaco.languages.CompletionItemKind.Snippet,
            insertText: s.body,
            insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: `${s.label} (user snippet)`,
            range,
          }));
        return { suggestions: [...user, ...builtin] };
      },
    });

    return () => { completionRef.current?.dispose(); completionRef.current = null; };
  }, [autocompleteEnabled, userSnippets, monacoReady]);

  // AI inline (ghost-text) completions — Phase 7 / A1. Routes through the active
  // AI provider (Ollama, llama.cpp, or cloud); debounced + cancellation-checked +
  // cached so it never blocks typing. Opt-in via "AI Autocomplete".
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco || !monacoReady || !autocompleteEnabled) return;
    if (typeof monaco.languages.registerInlineCompletionsProvider !== 'function') return;

    const cache = new Map<string, string>();
    const langs = lspCompletionsEnabled
      ? ['python', 'javascript', 'typescript', 'go', 'rust', 'c', 'cpp', 'java', 'ruby', 'php', 'shell']
      : ['python', 'javascript', 'typescript'];

    const providers = langs.map(lang => monaco.languages.registerInlineCompletionsProvider(lang, {
      provideInlineCompletions: async (model, position, _ctx, token) => {
        if (!useEditorStore.getState().autocompleteEnabled) return { items: [] };
        const before = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
        if (before.trim().length === 0) return { items: [] }; // skip empty lines / pure indent

        const offset = model.getOffsetAt(position);
        const { prefix, suffix } = sliceAroundCursor(model.getValue(), offset);
        const key = prefix.slice(-160);
        const atCursor = new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column);

        const cached = cache.get(key);
        if (cached !== undefined) {
          return cached ? { items: [{ insertText: cached, range: atCursor }] } : { items: [] };
        }

        await new Promise(r => setTimeout(r, 300)); // debounce
        if (token.isCancellationRequested) return { items: [] };

        try {
          const prompt = buildFimPrompt(prefix, suffix, model.getLanguageId());
          const r = await callActiveAIProvider([{ role: 'user', content: prompt }], { temperature: 0.1, maxTokens: 96 });
          const completion = (r.success && r.text) ? cleanCompletion(r.text) : '';
          cache.set(key, completion);
          if (cache.size > 200) cache.clear();
          if (token.isCancellationRequested || !completion) return { items: [] };
          return { items: [{ insertText: completion, range: atCursor }] };
        } catch {
          return { items: [] };
        }
      },
      freeInlineCompletions: () => {},
    }));

    return () => providers.forEach(p => p.dispose());
  }, [autocompleteEnabled, lspCompletionsEnabled, monacoReady]);

  // Code lens: ▶ Run in Terminal / 🐛 Debug above functions (multi-language via the symbol provider).
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco || !monacoReady) return;
    if (codeLensRef.current) { codeLensRef.current.dispose(); codeLensRef.current = null; }

    codeLensRef.current = monaco.languages.registerCodeLensProvider(
      ['python', 'javascript', 'typescript', 'go', 'rust', 'ruby', 'shell', 'c', 'cpp'],
      {
        provideCodeLenses: (model) => {
          const lang = model.getLanguageId();
          const code = model.getValue();
          // Monaco interprets a Windows drive letter as a URI scheme. Keep the original path.
          const runPath = useEditorStore.getState().files.find(file =>
            file.path && monaco.Uri.parse(file.path).toString() === model.uri.toString()
          )?.path ?? model.uri.fsPath;
          const lenses: Array<{
            range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
            id: string;
            command: { id: string; title: string; arguments: string[] };
          }> = [];

          for (const s of extractSymbols(code, lang).filter(sym => sym.kind === 'function')) {
            const range = { startLineNumber: s.line, startColumn: 1, endLineNumber: s.line, endColumn: 1 };
            if (s.name === 'main' || s.name === 'exploit') {
              lenses.push({ range, id: `run-${s.line}`, command: { id: 'vibe.runInTerminal', title: '▶ Run in Terminal', arguments: [runPath] } });
            }
            lenses.push({ range, id: `debug-${s.line}`, command: { id: 'vibe.debugFunction', title: '🐛 Debug', arguments: [model.uri.path, s.name] } });
          }

          // Python `if __name__ == '__main__':` entry point.
          if (lang === 'python') {
            code.split('\n').forEach((ln, i) => {
              if (ln.trim().startsWith('if __name__ ==')) {
                lenses.push({
                  range: { startLineNumber: i + 1, startColumn: 1, endLineNumber: i + 1, endColumn: 1 },
                  id: `runmain-${i}`,
                  command: { id: 'vibe.runInTerminal', title: '▶ Run in Terminal', arguments: [runPath] },
                });
              }
            });
          }

          return { lenses, dispose: () => {} };
        },
        resolveCodeLens: (_model, codeLens) => codeLens,
      },
    );

    return () => { codeLensRef.current?.dispose(); codeLensRef.current = null; };
  }, [monacoReady]);

  if (!activeFile) {
    const recentSessions = orchSessions.slice(0, 5);
    const newFile = () => {
      addFile({ name: 'Untitled', path: '', content: '', language: 'typescript', isModified: false });
    };
    return (
      <div className="flex-1 flex items-center justify-center bg-base text-subtext0 overflow-y-auto">
        <div className="max-w-2xl w-full px-6 py-8 space-y-6">
          {/* Wordmark */}
          <div className="text-center">
            <VibeIcon size={48} glow />
            <h2 className="text-2xl font-bold text-text mt-2">Vibe</h2>
            <p className="text-sm text-subtext0 mt-1">Local-first AI coding assistant</p>
          </div>

          {/* Start */}
          <div>
            <p className="text-[10px] uppercase tracking-widest text-subtext0/60 font-bold mb-2">Start</p>
            <div className="grid grid-cols-3 gap-2 text-left">
              <button onClick={newFile} className="bg-surface0 rounded-lg p-3 border border-surface1 hover:border-mauve/60 transition-colors text-left">
                <p className="text-xs font-semibold text-text mb-1">📄 New File</p>
                <kbd className="text-[10px] bg-mantle px-1.5 py-0.5 rounded text-subtext0">Ctrl+N</kbd>
              </button>
              <button onClick={() => window.electronAPI.openFileEmit()} className="bg-surface0 rounded-lg p-3 border border-surface1 hover:border-mauve/60 transition-colors text-left">
                <p className="text-xs font-semibold text-text mb-1">📂 Open File</p>
                <kbd className="text-[10px] bg-mantle px-1.5 py-0.5 rounded text-subtext0">Ctrl+O</kbd>
              </button>
              <button onClick={() => window.electronAPI.openProjectDialog()} className="bg-surface0 rounded-lg p-3 border border-surface1 hover:border-mauve/60 transition-colors text-left">
                <p className="text-xs font-semibold text-text mb-1">📁 Open Project</p>
                <kbd className="text-[10px] bg-mantle px-1.5 py-0.5 rounded text-subtext0">Ctrl+Alt+O</kbd>
              </button>
            </div>
          </div>

          {/* Tools & Panels */}
          <div>
            <p className="text-[10px] uppercase tracking-widest text-subtext0/60 font-bold mb-2">Panels</p>
            <div className="grid grid-cols-4 gap-2 text-left">
              <button onClick={() => window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }))} className="bg-surface0 rounded-lg p-2.5 border border-surface1 hover:border-mauve/40 transition-colors text-left cursor-pointer">
                <p className="text-[10px] font-semibold text-text">🧠 Orchestrator</p>
                <p className="text-[9px] text-subtext0">Multi-agent AI</p>
              </button>
              <button onClick={() => window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'exploitgen' } }))} className="bg-surface0 rounded-lg p-2.5 border border-surface1 hover:border-peach/40 transition-colors text-left cursor-pointer">
                <p className="text-[10px] font-semibold text-text">💣 Exploit</p>
                <p className="text-[9px] text-subtext0">ROP · Shellcode</p>
              </button>
              <button onClick={() => window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'ai' } }))} className="bg-surface0 rounded-lg p-2.5 border border-surface1 hover:border-blue/40 transition-colors text-left cursor-pointer">
                <p className="text-[10px] font-semibold text-text">💬 Chat AI</p>
                <p className="text-[9px] text-subtext0">Ask anything</p>
              </button>
              <button onClick={() => window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'tutor' } }))} className="bg-surface0 rounded-lg p-2.5 border border-surface1 hover:border-blue/40 transition-colors text-left cursor-pointer">
                <p className="text-[10px] font-semibold text-text">📖 Tutor</p>
                <p className="text-[9px] text-subtext0">Learn · Practice</p>
              </button>
            </div>
          </div>

          {/* Recent sessions */}
          {recentSessions.length > 0 && (
            <div className="text-left">
              <p className="text-[10px] uppercase tracking-widest text-subtext0/60 font-bold mb-2">Recent Sessions</p>
              <div className="space-y-1">
                {recentSessions.map((s: SessionInfo) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      void useOrchestratorStore.getState().loadSession(s.id);
                      window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
                    }}
                    className="w-full flex items-center justify-between bg-surface0/50 hover:bg-surface0 border border-transparent hover:border-mauve/40 rounded px-3 py-1.5 text-xs text-left transition-colors cursor-pointer"
                  >
                    <span className="text-text truncate flex-1">{s.name ?? s.id.slice(0, 12)}</span>
                    <span className="text-subtext0 flex-shrink-0 ml-2">{new Date(s.modified).toLocaleDateString()}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 relative">
      {/* Save state / AI review error indicator */}
      {(saveState !== 'idle' || reviewError) && (
        <div className={`absolute top-2 right-2 z-10 text-xs px-2 py-1 rounded ${
          reviewError            ? 'bg-red/20 text-red' :
          saveState === 'saving' ? 'bg-yellow/20 text-yellow' :
          saveState === 'saved'  ? 'bg-green/20 text-green' :
                                   'bg-red/20 text-red'
        }`}>
          {reviewError ? `✗ ${reviewError}` : saveState === 'saving' ? '⏳ Saving...' : saveState === 'saved' ? '✓ Saved' : `✗ ${saveError || 'Error'}`}
        </div>
      )}
      {/* Breadcrumb bar (Phase 2 / C4): file path + enclosing symbol */}
      {activeFile && !activeFile.binaryInfo && activeFile.path && (
        <div className="flex items-center gap-1 px-3 py-1 text-[10px] text-subtext0 bg-mantle/60 border-b border-surface0 overflow-x-auto flex-shrink-0">
          {activeFile.path.split('/').filter(Boolean).slice(-4).map((seg, i, arr) => (
            <span key={i} className="flex items-center gap-1 flex-shrink-0">
              <span className={i === arr.length - 1 ? 'text-text' : ''}>{seg}</span>
              {i < arr.length - 1 && <span className="text-overlay0">›</span>}
            </span>
          ))}
          {enclosingSymbol && (
            <>
              <span className="text-overlay0">›</span>
              <span className="text-mauve flex-shrink-0">
                {enclosingSymbol.kind === 'class' ? '🅒' : 'ƒ'} {enclosingSymbol.name}
              </span>
            </>
          )}
          <div className="ml-auto flex items-center gap-2 flex-shrink-0">
            {blameOn && blameMap.get(cursorLine) && (
              <span className="text-overlay0 italic">👤 {blameMap.get(cursorLine)!.author}, {blameMap.get(cursorLine)!.date}</span>
            )}
            <button
              onClick={() => { void aiReviewFile(); }}
              disabled={reviewing}
              className="px-1.5 rounded hover:bg-surface1 text-subtext0 hover:text-mauve disabled:opacity-50"
              title="AI review this file for issues (shows squiggles)"
            >
              {reviewing ? '⏳' : '✦'} Review
            </button>
            <button
              onClick={() => setBlameOn(b => !b)}
              className={`px-1.5 rounded hover:bg-surface1 ${blameOn ? 'text-mauve' : 'text-subtext0'}`}
              title="Toggle git blame for the current line"
            >
              Blame
            </button>
            {headContent !== null && (
              <button
                onClick={() => setDiffMode(d => !d)}
                className={`px-1.5 rounded hover:bg-surface1 ${diffMode ? 'text-mauve' : 'text-subtext0'}`}
                title="Toggle diff against the last commit (HEAD)"
              >
                ⇄ {diffMode ? 'Close diff' : 'Diff vs HEAD'}
              </button>
            )}
          </div>
        </div>
      )}
      {diffMode && headContent !== null && !activeFile.binaryInfo ? (
        <DiffEditor
          height="100%"
          language={activeFile.language}
          original={headContent}
          modified={activeFile.content}
          theme="vibe-dark"
          options={{ readOnly: true, renderSideBySide: true, fontSize, minimap: { enabled: false } }}
        />
      ) : (
      <Editor
        height="100%"
        language={activeFile.language}
        value={activeFile.content}
        theme="vibe-dark"
        path={activeFile.path}
        onMount={handleMount}
        onChange={(v) => {
          if (v === undefined) return;
          updateFileContent(activeFile.id, v);
          // Auto-save (afterDelay): debounce a save of this file when it has a real path.
          if (autoSaveMode === 'afterDelay' && activeFile.path) {
            const fileId = activeFile.id;
            if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
            autoSaveTimerRef.current = setTimeout(() => {
              void useEditorStore.getState().saveFile(fileId);
            }, autoSaveDelayMs);
          }
        }}
        loading={
          <div className="flex flex-col items-center justify-center gap-3 text-subtext0">
            <div className="w-8 h-8 border-4 border-mauve border-t-transparent rounded-full animate-spin"></div>
            <p className="text-sm font-medium">Initializing editor...</p>
          </div>
        }
        options={{
          fontSize, tabSize,
          wordWrap: wordWrap ? 'on' : 'off',
          minimap: { enabled: minimap },
          lineNumbers: lineNumbers ? 'on' : 'off',
          renderLineHighlight: 'line',
          cursorBlinking: 'smooth',
          cursorStyle: 'block',
          smoothScrolling: true,
          scrollBeyondLastLine: false,
          formatOnType: false,
          bracketPairColorization: { enabled: true },
          stickyScroll: { enabled: stickyScroll },
          guides: { indentation: indentGuides, bracketPairs: indentGuides },
          renderWhitespace,
          quickSuggestions: autocompleteEnabled,
          suggestOnTriggerCharacters: autocompleteEnabled,
          acceptSuggestionOnEnter: autocompleteEnabled ? 'on' : 'off',
          scrollbar: { useShadows: false, verticalScrollbarSize: 6, horizontalScrollbarSize: 6 },
        }}
      />
      )}
      {inlineEdit && (
        <InlineEdit
          code={inlineEdit.code}
          language={inlineEdit.language}
          onAccept={(newCode) => {
            const ed = editorRef.current;
            if (ed) { ed.executeEdits('ai-edit', [{ range: inlineEdit.range, text: newCode }]); ed.focus(); }
            setInlineEdit(null);
          }}
          onClose={() => setInlineEdit(null)}
        />
      )}
    </div>
  );
};

export default CodeEditor;
