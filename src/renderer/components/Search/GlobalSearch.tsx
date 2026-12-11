import React, { useState } from 'react';
import { useEditorStore } from '../../stores/editorStore';
import { shellQuote } from '../../utils/shellQuote';

const SEARCH_EXTENSIONS = [
  'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'c', 'cpp', 'h',
  'java', 'rb', 'sh', 'md', 'json', 'yaml', 'yml', 'toml',
];

const EXCLUDE_DIRS = ['node_modules', '.git', 'dist', 'build', '.next', 'target'];

interface SearchResult { file: string; line: number; content: string }

interface Props { rootPath?: string }

const GlobalSearch: React.FC<Props> = ({ rootPath }) => {
  const [query, setQuery]       = useState('');
  const [results, setResults]   = useState<SearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [maxResults] = useState(100);
  const [replaceVal, setReplaceVal] = useState('');
  const [replaceMsg, setReplaceMsg] = useState('');
  const [isReplacing, setIsReplacing] = useState(false);
  const { addFile, setActiveFile, files, updateFileContent, setFileModified, setSelection } = useEditorStore();

  const buildRegex = (): RegExp => {
    const pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(pattern, caseSensitive ? 'g' : 'gi');
  };

  const replaceAll = async () => {
    const fileList = Object.keys(grouped);
    if (!query || fileList.length === 0) return;
    // Validate regex before prompting or entering replacing state
    try {
      buildRegex();
    } catch (err) {
      setReplaceMsg(`Invalid regex: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (!window.confirm(`Replace all "${query}" with "${replaceVal}" across ${fileList.length} file(s)? This writes to disk.`)) return;
    setIsReplacing(true);
    setReplaceMsg('');
    try {
      // Literal replacement: escape $ so backreferences only apply in regex mode.
      const rep = useRegex ? replaceVal : replaceVal.replace(/\$/g, '$$$$');
      let changedFiles = 0, total = 0;
      for (const file of fileList) {
        const r = await window.electronAPI.readFile(file);
        if (!r.success || r.content === undefined || r.isBinary) continue;
        // Count via match, then replace with a STRING replacer so $-substitution works
        // (literal mode escapes $ in `rep`; regex mode keeps $1… backreferences live).
        const matches = r.content.match(buildRegex());
        const count = matches ? matches.length : 0;
        if (count === 0) continue;
        const newContent = r.content.replace(buildRegex(), rep);
        if (newContent === r.content) continue;
        const w = await window.electronAPI.writeFile(file, newContent);
        if (w.success) {
          changedFiles++; total += count;
          const open = files.find(f => f.path === file);
          if (open) { updateFileContent(open.id, newContent); setFileModified(open.id, false); }
        }
      }
      setReplaceMsg(`Replaced ${total} occurrence(s) in ${changedFiles} file(s)`);
      void search();
    } catch (err) {
      setReplaceMsg(`Replace failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsReplacing(false);
    }
  };

  const search = async () => {
    if (!query.trim() || !rootPath) {
      if (!rootPath) alert('Open a folder first to search');
      return;
    }
    if (useRegex) {
      try {
        buildRegex();
      } catch (err) {
        setReplaceMsg(`Invalid regex: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    setIsSearching(true);
    setResults([]);
    setReplaceMsg('');

    try {
      const includeFlags = SEARCH_EXTENSIONS.map(ext => `--include=${shellQuote(`*.${ext}`)}`);
      const excludeFlags = EXCLUDE_DIRS.map(dir => `--exclude-dir=${shellQuote(dir)}`);
      const flags = [
        caseSensitive ? '' : '-i',
        useRegex ? '-E' : '-F',
        '--binary-files=without-match',
        '-r',
        '-n',
        `-m ${maxResults}`,
        ...excludeFlags,
        ...includeFlags,
      ].filter(Boolean).join(' ');

      const r = await window.electronAPI.execute(
        `grep ${flags} -- ${shellQuote(query)} ${shellQuote(rootPath)} 2>/dev/null | head -n ${maxResults}`,
        '/tmp'
      );

      if (r.success && r.stdout) {
        const parsed: SearchResult[] = r.stdout.split('\n').filter(Boolean).map(line => {
          const m = line.match(/^(.+?):(\d+):(.*)$/);
          if (!m) return null;
          return { file: m[1], line: parseInt(m[2], 10), content: m[3] };
        }).filter(Boolean) as SearchResult[];
        setResults(parsed);
      }
    } finally {
      setIsSearching(false);
    }
  };

  const jumpToLine = (file: string, line: number) => {
    setSelection({ start: line, end: line });
    setTimeout(() => {
      document.dispatchEvent(new CustomEvent('vibe:goto-line', { detail: { file, line } }));
      window.dispatchEvent(new CustomEvent('vibe:goto-line', { detail: { file, line } }));
    }, 60);
  };

  const openResult = async (result: SearchResult) => {
    const existing = files.find(f => f.path === result.file);
    if (existing) {
      setActiveFile(existing.id);
      jumpToLine(result.file, result.line);
      return;
    }
    const r = await window.electronAPI.readFile(result.file);
    if (r.success && r.content !== undefined) {
      const name = result.file.split('/').pop() || 'file';

      if (r.isBinary) {
        // Binary files show BinaryAnalysisPanel via binaryInfo
        addFile({
          name,
          path: result.file,
          content: '',
          isModified: false,
          language: 'plaintext',
          binaryInfo: { fileSize: r.fileSize ?? 0, hexDump: r.content },
        });
      } else {
        addFile({ name, path: result.file, content: r.content, isModified: false, language: '' });
        jumpToLine(result.file, result.line);
      }
    }
  };

  const grouped = results.reduce<Record<string, SearchResult[]>>((acc, r) => {
    if (!acc[r.file]) acc[r.file] = [];
    acc[r.file].push(r);
    return acc;
  }, {});

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0">
        <span>🔎</span>
        <span className="font-semibold text-sm">Search</span>
      </div>

      <div className="p-3 border-b border-surface0 space-y-2">
        <input value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && search()}
          placeholder={rootPath ? 'Search across files...' : 'Open a folder to search'}
          className="input w-full" autoFocus />
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1 text-xs cursor-pointer">
            <input type="checkbox" checked={caseSensitive} onChange={e => setCaseSensitive(e.target.checked)} />
            <span className="text-subtext0">Case sensitive</span>
          </label>
          <label className="flex items-center gap-1 text-xs cursor-pointer">
            <input type="checkbox" checked={useRegex} onChange={e => setUseRegex(e.target.checked)} />
            <span className="text-subtext0">Regex</span>
          </label>
          <button onClick={search} disabled={!query || isSearching} className="btn-primary text-xs ml-auto">
            {isSearching ? '⏳' : '🔍'} Search
          </button>
        </div>
        <div className="flex items-center gap-2">
          <input value={replaceVal} onChange={e => setReplaceVal(e.target.value)}
            placeholder="Replace with…" className="input text-xs flex-1" />
          <button onClick={replaceAll} disabled={!query || isReplacing || results.length === 0}
            className="text-xs bg-yellow/20 text-yellow hover:bg-yellow/30 disabled:opacity-40 px-2 py-1 rounded whitespace-nowrap"
            title="Replace all matches across the searched files (writes to disk)">
            {isReplacing ? '⏳' : '↻'} Replace All
          </button>
        </div>
        {replaceMsg && <div className="text-[10px] text-green">{replaceMsg}</div>}
      </div>

      <div className="flex-1 overflow-y-auto">
        {isSearching && <div className="text-center text-mauve py-8 text-xs animate-pulse">Searching...</div>}
        {!isSearching && results.length === 0 && query && (
          <div className="text-center text-subtext0 py-8 text-xs">No results found for "{query}"</div>
        )}
        {!isSearching && results.length === 0 && !query && (
          <div className="text-center text-subtext0 py-8 text-xs">
            <div className="text-4xl mb-2">🔎</div>
            <p>Search across all files in the open folder</p>
          </div>
        )}
        {Object.entries(grouped).map(([file, fileResults]) => (
          <div key={file}>
            <div className="px-3 py-1.5 bg-crust text-xs font-semibold text-blue truncate sticky top-0"
              title={file}>
              📄 {file.split('/').slice(-2).join('/')}
              <span className="text-subtext0 ml-1">({fileResults.length})</span>
            </div>
            {fileResults.map((r, i) => (
              <div key={i} onClick={() => openResult(r)}
                className="px-4 py-1.5 hover:bg-surface0 cursor-pointer border-b border-surface0/20">
                <span className="text-subtext0 text-xs mr-2">{r.line}</span>
                <span className="text-text text-xs font-mono">{r.content.trim().slice(0, 120)}</span>
              </div>
            ))}
          </div>
        ))}
        {results.length >= maxResults && (
          <div className="text-center py-3 text-subtext0 text-xs">
            Showing first {maxResults} results — refine your query
          </div>
        )}
      </div>
    </div>
  );
};

export default GlobalSearch;
