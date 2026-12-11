import type { Monaco } from '@monaco-editor/react';
import { shellQuote } from '../../utils/shellQuote';

/**
 * Phase 3 language features: external formatters, built-in diagnostics tuning,
 * and a reusable diagnostics publisher (also used by Phase 9 AI diagnostics).
 */

/** External formatters that rewrite a temp file in place. Maps language id → shell command. */
export const EXTERNAL_FORMATTERS: Record<string, (tmp: string) => string> = {
  python: (t) => `black -q ${shellQuote(t)} 2>&1`,
  go: (t) => `gofmt -w ${shellQuote(t)} 2>&1`,
  rust: (t) => `rustfmt ${shellQuote(t)} 2>&1`,
  c: (t) => `clang-format -i ${shellQuote(t)} 2>&1`,
  cpp: (t) => `clang-format -i ${shellQuote(t)} 2>&1`,
};

/**
 * Tune built-in TS/JS diagnostics: keep real SYNTAX squiggles, suppress the noisy
 * SEMANTIC false-positives that single-file editing produces without the project's
 * tsconfig/module graph. (Full semantic analysis is the future real-LSP phase.)
 */
export function configureDiagnostics(monaco: Monaco): void {
  try {
    const opts = { noSemanticValidation: true, noSyntaxValidation: false, noSuggestionDiagnostics: true };
    monaco.languages.typescript?.typescriptDefaults?.setDiagnosticsOptions(opts);
    monaco.languages.typescript?.javascriptDefaults?.setDiagnosticsOptions(opts);
  } catch {
    // typescript worker/namespace not available — non-fatal.
  }
}

export interface DiagnosticInput {
  line: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  message: string;
  severity: 'error' | 'warning' | 'info';
}

/** Parse a model's JSON review output into diagnostics (tolerant of surrounding prose). */
export function parseDiagnostics(text: string): DiagnosticInput[] {
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[0]);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((d): d is { line: number; message: unknown; severity?: unknown } =>
        d && typeof d.line === 'number' && d.message != null)
      .map((d) => ({
        line: d.line,
        message: String(d.message),
        severity: (d.severity === 'error' || d.severity === 'warning' || d.severity === 'info')
          ? d.severity : 'warning',
      }));
  } catch {
    return [];
  }
}

/** Publish markers (squiggles) onto a model. Reused by external linters + AI review (Phase 9). */
export function publishDiagnostics(
  monaco: Monaco,
  model: Parameters<Monaco['editor']['setModelMarkers']>[0],
  diagnostics: DiagnosticInput[],
  owner = 'vibe',
): void {
  const sev = {
    error: monaco.MarkerSeverity.Error,
    warning: monaco.MarkerSeverity.Warning,
    info: monaco.MarkerSeverity.Info,
  };
  monaco.editor.setModelMarkers(model, owner, diagnostics.map((d) => ({
    startLineNumber: d.line,
    startColumn: d.column ?? 1,
    endLineNumber: d.endLine ?? d.line,
    endColumn: d.endColumn ?? 1000,
    message: d.message,
    severity: sev[d.severity],
  })));
}
