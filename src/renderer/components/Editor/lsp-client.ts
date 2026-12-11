import type { Monaco } from '@monaco-editor/react';

/**
 * Renderer LSP client (roadmap L1). Registers Monaco providers (completion, hover,
 * definition, rename) backed by real language servers via the lsp:* IPC, and converts
 * server diagnostics → Monaco markers. The editor's heuristic providers remain as a
 * fallback when no server is installed.
 */

export interface LspCtx { language: string; absPath: string }

interface LspPosition { line: number; character: number }
interface LspRange { start: LspPosition; end: LspPosition }
interface LspMarkupOrString { value?: string }
interface LspCompletionItem {
  label: string | { label: string };
  kind?: number;
  insertText?: string;
  insertTextFormat?: number;
  detail?: string;
  documentation?: string | LspMarkupOrString;
}
interface LspCompletionList { items: LspCompletionItem[] }
interface LspHover { contents: string | LspMarkupOrString | Array<string | LspMarkupOrString> }
interface LspLocation { uri?: string; targetUri?: string; range?: LspRange; targetRange?: LspRange; targetSelectionRange?: LspRange }
interface LspTextEdit { range: LspRange; newText: string }
interface LspWorkspaceEdit { changes?: Record<string, LspTextEdit[]> }
export interface LspDiagnostic { range: LspRange; message: string; severity?: number; source?: string }

const toLspPos = (p: { lineNumber: number; column: number }): LspPosition => ({ line: p.lineNumber - 1, character: p.column - 1 });
const toMonacoRange = (r: LspRange) => ({
  startLineNumber: r.start.line + 1, startColumn: r.start.character + 1,
  endLineNumber: r.end.line + 1, endColumn: r.end.character + 1,
});

function lspKindToMonaco(monaco: Monaco, kind?: number): number {
  const K = monaco.languages.CompletionItemKind;
  const map: Record<number, number> = {
    1: K.Text, 2: K.Method, 3: K.Function, 4: K.Constructor, 5: K.Field, 6: K.Variable,
    7: K.Class, 8: K.Interface, 9: K.Module, 10: K.Property, 11: K.Unit, 12: K.Value,
    13: K.Enum, 14: K.Keyword, 15: K.Snippet, 16: K.Color, 17: K.File, 18: K.Reference,
    19: K.Folder, 20: K.EnumMember, 21: K.Constant, 22: K.Struct, 23: K.Event, 24: K.Operator, 25: K.TypeParameter,
  };
  return (kind !== undefined && map[kind] !== undefined) ? map[kind] : K.Text;
}

const hoverText = (c: LspHover['contents']): string => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(x => (typeof x === 'string' ? x : x.value ?? '')).join('\n');
  return c.value ?? '';
};

export function lspDiagnosticsToMarkers(monaco: Monaco, diags: LspDiagnostic[]) {
  const sev: Record<number, number> = {
    1: monaco.MarkerSeverity.Error, 2: monaco.MarkerSeverity.Warning,
    3: monaco.MarkerSeverity.Info, 4: monaco.MarkerSeverity.Hint,
  };
  return diags.map(d => ({
    ...toMonacoRange(d.range),
    message: d.message,
    severity: (d.severity !== undefined && sev[d.severity] !== undefined) ? sev[d.severity] : monaco.MarkerSeverity.Info,
    source: d.source ?? 'lsp',
  }));
}

export function registerLspProviders(monaco: Monaco, getCtx: () => LspCtx | null): { dispose(): void } {
  const req = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const ctx = getCtx();
    if (!ctx) return null;
    const r = await window.electronAPI.lspRequest(ctx.language, ctx.absPath, method, params);
    return r.ok ? r.result : null;
  };

  const completion = monaco.languages.registerCompletionItemProvider('*', {
    triggerCharacters: ['.', ':', '>', '"', "'", '/', '@', '<'],
    provideCompletionItems: async (model, position) => {
      const result = await req('textDocument/completion', { position: toLspPos(position) });
      if (!result) return { suggestions: [] };
      const items: LspCompletionItem[] = Array.isArray(result) ? result as LspCompletionItem[] : (result as LspCompletionList).items ?? [];
      const word = model.getWordUntilPosition(position);
      const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
      return {
        suggestions: items.slice(0, 200).map((it) => {
          const label = typeof it.label === 'string' ? it.label : it.label.label;
          return {
            label,
            kind: lspKindToMonaco(monaco, it.kind),
            insertText: it.insertText ?? label,
            insertTextRules: it.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
            detail: it.detail,
            documentation: typeof it.documentation === 'string' ? it.documentation : it.documentation?.value,
            range,
          };
        }),
      };
    },
  });

  const hover = monaco.languages.registerHoverProvider('*', {
    provideHover: async (_model, position) => {
      const r = await req('textDocument/hover', { position: toLspPos(position) }) as LspHover | null;
      if (!r || !r.contents) return null;
      const value = hoverText(r.contents);
      return value ? { contents: [{ value }] } : null;
    },
  });

  const definition = monaco.languages.registerDefinitionProvider('*', {
    provideDefinition: async (model, position) => {
      const r = await req('textDocument/definition', { position: toLspPos(position) });
      if (!r) return null;
      const locs: LspLocation[] = Array.isArray(r) ? r as LspLocation[] : [r as LspLocation];
      return locs
        .filter((l) => l && (l.range || l.targetRange || l.targetSelectionRange))
        .map((l) => {
          const targetUri = l.targetUri ?? l.uri;
          const targetRange = (l.targetSelectionRange ?? l.targetRange ?? l.range) as LspRange;
          return {
            uri: targetUri ? monaco.Uri.parse(targetUri) : model.uri,
            range: toMonacoRange(targetRange),
          };
        });
    },
  });

  const rename = monaco.languages.registerRenameProvider('*', {
    provideRenameEdits: async (model, position, newName) => {
      const r = await req('textDocument/rename', { position: toLspPos(position), newName }) as LspWorkspaceEdit | null;
      if (!r || !r.changes) return { edits: [] };
      const edits: Array<{ resource: typeof model.uri; versionId: number | undefined; textEdit: { range: ReturnType<typeof toMonacoRange>; text: string } }> = [];
      for (const [uri, changes] of Object.entries(r.changes)) {
        const resource = monaco.Uri.parse(uri);
        const targetModel = monaco.editor.getModel(resource);
        const versionId = targetModel ? targetModel.getVersionId() : undefined;
        for (const e of changes) {
          edits.push({ resource, versionId, textEdit: { range: toMonacoRange(e.range), text: e.newText } });
        }
      }
      return { edits };
    },
  });

  return { dispose: () => { completion.dispose(); hover.dispose(); definition.dispose(); rename.dispose(); } };
}
