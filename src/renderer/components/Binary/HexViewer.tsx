import React, { useEffect, useRef, useState } from 'react';
import { shellQuote, clampSafeInt } from '../../utils/shellQuote';

interface HexLine { address: string; bytes: string[]; ascii: string }

const HexViewer: React.FC = () => {
  const [filePath, setFilePath] = useState('');
  const [lines, setLines]       = useState<HexLine[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [offset, setOffset]     = useState(0);
  const [search, setSearch]     = useState('');
  const [total, setTotal]       = useState(0);
  const [searchStatus, setSearchStatus] = useState<{ text: string; isError: boolean } | null>(null);
  const searchSeqRef = useRef(0);
  const PAGE = 64;

  useEffect(() => {
    searchSeqRef.current += 1;
    setSearchStatus(null);
  }, [filePath]);

  const loadFile = async (path: string) => {
    setIsLoading(true);
    const limit = clampSafeInt(PAGE + offset, 1, 1_000_000);
    const quotedPath = shellQuote(path);
    const r = await window.electronAPI.execute(`xxd -g 1 ${quotedPath} 2>/dev/null | head -n ${limit}`, '/tmp');
    if (r.success && r.stdout) {
      const parsed = parseXXD(r.stdout);
      setLines(parsed);
    }
    const sz = await window.electronAPI.execute(`wc -c < ${quotedPath}`, '/tmp');
    setTotal(parseInt(sz.stdout?.trim() || '0', 10));
    setIsLoading(false);
  };

  const parseXXD = (dump: string): HexLine[] => {
    return dump.split('\n').filter(Boolean).map(line => {
      const m = line.match(/^([0-9a-f]+):\s+((?:[0-9a-f]{2} )+)\s+(.*)/);
      if (!m) return null;
      const bytes = m[2].trim().split(' ');
      return { address: m[1].padStart(8, '0'), bytes, ascii: m[3] };
    }).filter(Boolean) as HexLine[];
  };

  const openFile = async () => {
    const r = await window.electronAPI.openFileDialog({ properties: ['openFile'], filters: [{ name: 'All Files', extensions: ['*'] }] });
    if (!r.canceled && r.filePaths[0]) { setFilePath(r.filePaths[0]); setOffset(0); loadFile(r.filePaths[0]); }
  };

  const handleSearch = async () => {
    if (!filePath || !search) return;
    const seq = ++searchSeqRef.current;
    setSearchStatus(null);
    await window.electronAPI
      .execute(
        `grep -F -boa -- ${shellQuote(search)} ${shellQuote(filePath)} | head -n 20`,
        '/tmp'
      )
      .then(r => {
        if (seq !== searchSeqRef.current) return;
        if (r.stdout) {
          setSearchStatus({ text: r.stdout.trim(), isError: false });
        } else if (r.stderr) {
          setSearchStatus({ text: r.stderr.trim(), isError: true });
        } else {
          setSearchStatus({ text: 'Not found', isError: false });
        }
      })
      .catch((err: unknown) => {
        if (seq !== searchSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setSearchStatus({ text: `Search failed: ${msg}`, isError: true });
      });
  };

  const loadMore = async () => {
    const newOffset = clampSafeInt(offset + PAGE, 0, 1_000_000);
    const startLine = newOffset + 1;
    const endLine = newOffset + PAGE;
    setOffset(newOffset);
    setIsLoading(true);
    const r = await window.electronAPI.execute(
      `xxd -g 1 ${shellQuote(filePath)} 2>/dev/null | sed -n '${startLine},${endLine}p'`,
      '/tmp'
    );
    if (r.success && r.stdout) setLines(prev => [...prev, ...parseXXD(r.stdout || '')]);
    setIsLoading(false);
  };

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0">
        <span>🔢</span>
        <span className="font-semibold text-sm">Hex Viewer</span>
        {total > 0 && <span className="text-xs text-subtext0">{total.toLocaleString()} bytes</span>}
      </div>

      <div className="flex gap-2 p-3 border-b border-surface0">
        <input value={filePath} onChange={e => setFilePath(e.target.value)}
          placeholder="/path/to/file" className="input text-sm flex-1" />
        <button onClick={openFile} className="btn-secondary text-sm">📂</button>
        <button onClick={() => filePath && loadFile(filePath)} disabled={!filePath} className="btn-primary text-sm">Load</button>
      </div>

      <div className="flex gap-2 px-3 py-1.5 border-b border-surface0">
        <input value={search} onChange={e => setSearch(e.target.value)}
          placeholder="Search string..." className="input text-xs flex-1" />
        <button onClick={handleSearch} disabled={!search || !filePath} className="btn-secondary text-xs">Search</button>
      </div>

      {searchStatus && (
        <div className={`px-3 py-1.5 border-b border-surface0 text-xs font-mono flex items-start gap-2 ${searchStatus.isError ? 'bg-red/10 text-red' : 'bg-surface0/40 text-text'}`}>
          <pre className="flex-1 whitespace-pre-wrap break-all max-h-24 overflow-y-auto">{searchStatus.text}</pre>
          <button onClick={() => setSearchStatus(null)} className="text-subtext0 hover:text-text flex-shrink-0" title="Dismiss">×</button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-3 font-mono text-xs">
        {isLoading && !lines.length && <div className="text-center text-mauve py-8 animate-pulse">Loading...</div>}
        {!lines.length && !isLoading && (
          <div className="text-center text-subtext0 py-8">
            <div className="text-4xl mb-2">🔢</div>
            <p>Open a file to view its hex content</p>
          </div>
        )}
        {lines.length > 0 && (
          <table className="w-full border-collapse">
            <thead className="sticky top-0 bg-crust text-subtext0">
              <tr>
                <th className="text-left px-1 pr-4 py-0.5">Offset</th>
                <th className="text-left px-1">Bytes (16 per row)</th>
                <th className="text-left px-2">ASCII</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, i) => (
                <tr key={i} className={i % 2 === 0 ? '' : 'bg-surface0/30'}>
                  <td className="px-1 pr-4 py-0.5 text-overlay1 select-none">{line.address}</td>
                  <td className="px-1 py-0.5">
                    <div className="flex flex-wrap gap-0.5">
                      {line.bytes.map((b, j) => (
                        <span key={j} className={`
                          ${b === '00' ? 'text-overlay0' : b >= '20' && b <= '7e' ? 'text-green' : 'text-text'}
                        `}>{b}</span>
                      ))}
                    </div>
                  </td>
                  <td className="px-2 py-0.5 text-yellow">{line.ascii}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {lines.length > 0 && lines.length < Math.ceil(total / 16) && (
          <div className="text-center py-3">
            <button onClick={loadMore} disabled={isLoading} className="btn-secondary text-xs">
              {isLoading ? 'Loading...' : `Load more (${lines.length * 16} / ${total} bytes)`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default HexViewer;
