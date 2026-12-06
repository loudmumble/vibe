import type { Monaco } from '@monaco-editor/react';

/**
 * Lightweight, regex-based code symbols — powers Monaco "Go to Symbol" (Ctrl+Shift+O),
 * the breadcrumb bar, and in-file rename. Heuristic (no LSP); real LSP is a future phase.
 */
export interface CodeSymbol {
  name: string;
  kind: 'function' | 'class' | 'method';
  line: number;
}

const PATTERNS: Record<string, Array<{ re: RegExp; kind: CodeSymbol['kind'] }>> = {
  default: [
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, kind: 'function' },
    { re: /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
    { re: /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*[:=].*=>/, kind: 'function' },
  ],
  python: [
    { re: /^\s*def\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  go: [
    { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*type\s+([A-Za-z_]\w*)\s+struct/, kind: 'class' },
  ],
  rust: [
    { re: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:pub\s+)?struct\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([A-Za-z_]\w*)/, kind: 'class' },
  ],
};

const langPatterns = (language: string) => PATTERNS[language] ?? PATTERNS.default;

export function extractSymbols(code: string, language: string): CodeSymbol[] {
  const pats = langPatterns(language);
  const symbols: CodeSymbol[] = [];
  code.split('\n').forEach((line, i) => {
    for (const { re, kind } of pats) {
      const m = line.match(re);
      if (m && m[1]) { symbols.push({ name: m[1], kind, line: i + 1 }); break; }
    }
  });
  return symbols;
}

/** Register the document-symbol + rename providers. Returns a disposer for both. */
export function registerSymbolProviders(monaco: Monaco): { dispose(): void } {
  const symbolProvider = monaco.languages.registerDocumentSymbolProvider('*', {
    provideDocumentSymbols: (model) => {
      const symbols = extractSymbols(model.getValue(), model.getLanguageId());
      return symbols.map((s) => {
        const range = { startLineNumber: s.line, startColumn: 1, endLineNumber: s.line, endColumn: 1 };
        return {
          name: s.name,
          detail: '',
          kind: s.kind === 'class' ? monaco.languages.SymbolKind.Class
              : s.kind === 'method' ? monaco.languages.SymbolKind.Method
              : monaco.languages.SymbolKind.Function,
          tags: [],
          range,
          selectionRange: range,
        };
      });
    },
  });

  const renameProvider = monaco.languages.registerRenameProvider('*', {
    provideRenameEdits: (model, position, newName) => {
      const word = model.getWordAtPosition(position);
      if (!word) return { edits: [] };
      const escaped = word.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matches = model.findMatches(`\\b${escaped}\\b`, true, true, true, null, false);
      return {
        edits: matches.map((m) => ({
          resource: model.uri,
          versionId: model.getVersionId(),
          textEdit: { range: m.range, text: newName },
        })),
      };
    },
  });

  return { dispose: () => { symbolProvider.dispose(); renameProvider.dispose(); } };
}
