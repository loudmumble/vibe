/**
 * CodePlayground — Interactive "Try It" runner for code examples in lessons.
 * Lets students edit and run example code inline, seeing stdout immediately.
 * Uses the same tutor:run-tests sandbox (stdin/stdout capture).
 */
import React, { useState, useRef } from 'react';
import MonacoEditor, { OnMount } from '@monaco-editor/react';

function toMonacoLang(lang: string): string {
  const map: Record<string, string> = {
    python: 'python', javascript: 'javascript', typescript: 'typescript',
    go: 'go', rust: 'rust', c: 'c', cpp: 'cpp', sql: 'sql',
    bash: 'shell', assembly: 'plaintext',
  };
  return map[lang?.toLowerCase()] ?? 'plaintext';
}

/** Languages supported by the tutor:run-tests sandbox */
const RUNNABLE_LANGUAGES = new Set(['python', 'javascript', 'typescript', 'go', 'rust', 'c', 'cpp', 'bash']);

interface CodePlaygroundProps {
  code: string;
  language: string;
}

export const CodePlayground: React.FC<CodePlaygroundProps> = ({ code, language }) => {
  const canRun = RUNNABLE_LANGUAGES.has(language.toLowerCase());
  const [isOpen, setIsOpen] = useState(false);
  const [editedCode, setEditedCode] = useState(code);
  const [output, setOutput] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);

  const handleRun = async () => {
    setIsRunning(true);
    setOutput(null);
    setError(null);
    try {
      // Use tutor:run-tests with a single "capture output" test
      const res = await window.electronAPI.tutorRunTests({
        code: editedCode,
        language: language.toLowerCase(),
        testCases: [{
          name: 'output',
          input: '',
          expectedOutput: '%%CAPTURE%%', // Will always "fail" — we just want stdout
        }],
      });
      if (res.success && res.results && res.results.length > 0) {
        const result = res.results[0];
        if (result.error === 'compile_error') {
          setError(result.actual || 'Compilation error');
        } else if (result.error === 'timeout') {
          setError('Execution timed out (5s limit)');
        } else if (result.error === 'runtime_error') {
          setError(result.actual || 'Runtime error');
        } else {
          setOutput(result.actual || '(no output)');
        }
      } else {
        setError(res.error ?? 'Failed to run code');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsRunning(false);
    }
  };

  const handleReset = () => {
    setEditedCode(code);
    if (editorRef.current) editorRef.current.setValue(code);
    setOutput(null);
    setError(null);
  };

  // Don't show playground for unsupported languages (SQL, assembly, etc.)
  if (!canRun) return null;

  if (!isOpen) {
    return (
      <button
        onClick={() => setIsOpen(true)}
        className="mt-2 px-3 py-1.5 text-xs bg-blue/10 text-blue border border-blue/20 rounded-md
          hover:bg-blue/20 transition-colors cursor-pointer flex items-center gap-1.5"
      >
        <span>▶</span> Try It — edit & run this code
      </button>
    );
  }

  return (
    <div className="mt-3 rounded-lg border border-blue/20 bg-crust overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-1.5 bg-blue/5 border-b border-blue/10">
        <span className="text-blue text-xs font-bold">▶ Playground</span>
        <span className="text-overlay0 text-[10px]">{language}</span>
        <div className="ml-auto flex gap-1.5">
          <button
            onClick={handleReset}
            className="px-2 py-0.5 text-[10px] text-subtext0 hover:text-text transition-colors cursor-pointer"
          >
            ↻ Reset
          </button>
          <button
            onClick={handleRun}
            disabled={isRunning}
            className="px-2.5 py-0.5 text-[10px] bg-blue/20 text-blue rounded hover:bg-blue/30
              disabled:opacity-40 transition-colors cursor-pointer font-medium"
          >
            {isRunning ? '⟳ Running...' : '▶ Run'}
          </button>
          <button
            onClick={() => setIsOpen(false)}
            className="px-1.5 py-0.5 text-[10px] text-overlay0 hover:text-red transition-colors cursor-pointer"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="border-b border-surface0" style={{ height: 200 }}>
        <MonacoEditor
          height={200}
          language={toMonacoLang(language)}
          defaultValue={code}
          theme="vs-dark"
          onMount={(editor) => { editorRef.current = editor; }}
          onChange={(value) => setEditedCode(value ?? '')}
          options={{
            minimap: { enabled: false },
            lineNumbers: 'on',
            wordWrap: 'on',
            scrollBeyondLastLine: false,
            fontSize: 12,
            tabSize: 2,
            renderLineHighlight: 'line',
            scrollbar: { verticalScrollbarSize: 6, horizontalScrollbarSize: 6, useShadows: false },
          }}
          loading={
            <div className="flex items-center justify-center h-full bg-crust text-subtext0 text-xs">
              Loading editor...
            </div>
          }
        />
      </div>

      {(output !== null || error !== null) && (
        <div className="px-3 py-2 bg-mantle border-t border-surface0">
          <p className="text-[10px] text-overlay0 uppercase tracking-wide mb-1 font-medium">Output</p>
          <pre className={`text-xs font-mono whitespace-pre-wrap leading-relaxed ${
            error ? 'text-red' : 'text-green'
          }`}>
            {error ?? output}
          </pre>
        </div>
      )}
    </div>
  );
};
