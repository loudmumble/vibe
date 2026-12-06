import React, { useState } from 'react';

interface HeapChunk {
  offset:     number;
  prevSize:   number;
  size:       number;
  flags:      { prevInUse: boolean; mmapped: boolean; nonMainArena: boolean };
  data:       string;
  isFree:     boolean;
}

const HeapVisualizer: React.FC = () => {
  const [pid,       setPid]       = useState('');
  const [loading,   setLoading]   = useState(false);
  const [error,     setError]     = useState('');
  const [chunks,    setChunks]    = useState<HeapChunk[]>([]);
  const [selected,  setSelected]  = useState<HeapChunk | null>(null);
  const [rawInfo,   setRawInfo]   = useState<{ startAddr: string; endAddr: string; totalSize: number } | null>(null);
  const [hexDump,   setHexDump]   = useState('');
  const [showHex,   setShowHex]   = useState(false);

  const analyze = async () => {
    const pidNum = parseInt(pid.trim());
    if (isNaN(pidNum) || pidNum <= 0) { setError('Enter a valid PID'); return; }

    setLoading(true);
    setError('');
    setChunks([]);
    setSelected(null);
    setHexDump('');

    try {
      const r = await window.electronAPI.heapAnalyze(pidNum);
      if (!r.success) { setError(r.error ?? 'Analysis failed'); setLoading(false); return; }

      setRawInfo({ startAddr: String(r.startAddr ?? ''), endAddr: String(r.endAddr ?? ''), totalSize: r.totalSize ?? 0 });
      setHexDump(r.hexDump ?? '');

      // Parse glibc malloc chunks from the hex dump
      // Each chunk: [prev_size (8B)] [size (8B, low 3 bits = flags)] [data...]
      // We parse from the xxd output lines
      const parsed = parseHeapChunks(r.hexDump ?? '', r.totalSize ?? 0);
      setChunks(parsed);
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : String(e)));
    }

    setLoading(false);
  };

  // Parse xxd hex dump into glibc malloc chunks
  const parseHeapChunks = (xxdOutput: string, totalSize: number): HeapChunk[] => {
    if (!xxdOutput) return [];

    // Parse hex bytes from xxd output
    const bytes: number[] = [];
    for (const line of xxdOutput.split('\n')) {
      const m = line.match(/^[0-9a-f]+:\s+((?:[0-9a-f]{2} ?){1,16})/);
      if (!m) continue;
      const hexPart = m[1].trim().replace(/ /g, '');
      for (let i = 0; i < hexPart.length; i += 2) {
        bytes.push(parseInt(hexPart.slice(i, i+2), 16));
      }
    }

    if (bytes.length < 16) return [];

    const chunks: HeapChunk[] = [];
    let offset = 0;

    // Skip first 16 bytes (padding at heap start before first real chunk)
    // In glibc the first chunk is preceded by a pad
    // Look for first chunk at offset 0 or 16

    while (offset + 16 <= bytes.length && chunks.length < 100) {
      // Read 8-byte little-endian value
      const readU64 = (off: number) => {
        if (off + 8 > bytes.length) return 0;
        let val = 0;
        for (let i = 0; i < 8; i++) {
          val += bytes[off + i] * Math.pow(256, i);
        }
        return val;
      };

      const prevSize = readU64(offset);
      const sizeWord = readU64(offset + 8);
      const flags = {
        prevInUse:    !!(sizeWord & 1),
        mmapped:      !!(sizeWord & 2),
        nonMainArena: !!(sizeWord & 4),
      };
      const chunkSize = sizeWord & ~0x7;

      // Sanity check: chunk size must be >= 16 and aligned to 16
      if (chunkSize < 16 || chunkSize > totalSize || (chunkSize & 0xF) !== 0) {
        // Skip 16 bytes and try to re-sync
        offset += 16;
        continue;
      }

      // Data bytes (up to first 32 bytes)
      const dataEnd  = Math.min(offset + 16 + 16, bytes.length);
      const dataBytes = bytes.slice(offset + 16, dataEnd);
      const data     = dataBytes.map(b => b.toString(16).padStart(2, '0')).join(' ');

      // Heuristic: if fd pointer (bytes 16-24) looks like a heap address (roughly 0x55xx or 0x56xx), it's free
      const fdVal  = readU64(offset + 16);
      const isFree = fdVal > 0x555000000000 && fdVal < 0x700000000000;

      chunks.push({ offset, prevSize, size: chunkSize, flags, data, isFree });
      offset += chunkSize;
    }

    return chunks;
  };

  const chunkColor = (c: HeapChunk) => {
    if (c.isFree) return { bg: '#89b4fa22', border: '#89b4fa', label: 'FREE',  lc: '#89b4fa' };
    return              { bg: '#a6e3a122', border: '#a6e3a1', label: 'ALLOC', lc: '#a6e3a1' };
  };

  const fmtSize = (n: number) =>
    n >= 1024 ? `${(n/1024).toFixed(1)}K` : `${n}B`;

  const totalChunks = chunks.length;
  const freeChunks  = chunks.filter(c => c.isFree).length;
  const allocChunks = totalChunks - freeChunks;

  return (
    <div className="flex flex-col h-full bg-base text-text">
      {/* Header */}
      <div className="px-3 py-2 bg-mantle border-b border-surface0 flex-shrink-0">
        <div className="flex items-center gap-2 mb-2">
          <span className="font-bold text-sm text-blue">🏗️ Heap Visualizer</span>
          <span className="text-xs text-subtext0">pwndbg-style malloc chunk analysis</span>
        </div>
        <div className="flex gap-2">
          <input
            value={pid}
            onChange={e => setPid(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && analyze()}
            placeholder="PID (e.g. 12345)"
            className="flex-1 bg-surface0 border border-surface1 rounded px-2 py-1 text-sm outline-none focus:border-blue font-mono"
          />
          <button
            onClick={analyze}
            disabled={loading || !pid.trim()}
            className="px-3 py-1 bg-blue/20 text-blue border border-blue/30 rounded text-xs hover:bg-blue/30 disabled:opacity-50"
          >
            {loading ? '⏳' : '🔍 Analyze'}
          </button>
        </div>
      </div>

      {error && (
        <div className="mx-3 mt-2 text-xs text-red bg-red/10 border border-red/20 rounded px-2 py-1 flex-shrink-0">
          {error}
          {error.includes('Permission') && (
            <span className="ml-1 text-subtext0">(Try running with sudo or gdb -p {pid})</span>
          )}
        </div>
      )}

      {rawInfo && (
        <div className="flex items-center gap-4 px-3 py-1.5 bg-surface0/50 border-b border-surface0 text-xs text-subtext0 flex-shrink-0">
          <span>Heap: <span className="text-blue font-mono">{rawInfo.startAddr}</span> – <span className="font-mono text-blue">{rawInfo.endAddr}</span></span>
          <span>Size: <span className="text-text">{fmtSize(rawInfo.totalSize)}</span></span>
          <span>Chunks: <span className="text-green">{allocChunks} alloc</span> · <span className="text-blue">{freeChunks} free</span></span>
        </div>
      )}

      <div className="flex-1 overflow-hidden flex min-h-0">
        {/* Chunk visualization */}
        <div className="flex-1 overflow-auto p-3">
          {chunks.length === 0 && !loading && !error && (
            <div className="text-center text-subtext0 text-xs mt-8 space-y-2">
              <div className="text-3xl">🏗️</div>
              <div>Enter a PID to visualize its heap chunks.</div>
              <div className="text-subtext0/70 text-xs max-w-xs mx-auto">
                Parses /proc/PID/mem to read heap memory and shows glibc malloc chunk layout.
                Requires read permission on the process (same user or root).
              </div>
              <div className="mt-4 text-xs text-subtext0/70">
                <div>Tip: start a vulnerable binary in terminal first:</div>
                <code className="bg-surface0 px-1 rounded">./vuln &amp; sleep 1 &amp;&amp; pidof vuln</code>
              </div>
            </div>
          )}

          {chunks.length > 0 && (
            <>
              {/* Visual chunk map */}
              <div className="mb-4">
                <div className="text-xs text-subtext0 mb-2 font-bold">CHUNK MAP (click to inspect)</div>
                <div className="flex flex-wrap gap-1">
                  {chunks.map((c, i) => {
                    const col  = chunkColor(c);
                    const wRem = Math.max(20, Math.min(120, (c.size / 16)));
                    return (
                      <button
                        key={i}
                        onClick={() => setSelected(c === selected ? null : c)}
                        title={`+0x${c.offset.toString(16)} | size=${c.size} | ${col.label}`}
                        style={{
                          width:       `${wRem}px`,
                          height:      '28px',
                          border:      `1px solid ${col.border}`,
                          background:  selected === c ? col.border + '44' : col.bg,
                          minWidth:    '20px',
                          borderRadius: '3px',
                          display:     'flex',
                          alignItems:  'center',
                          justifyContent: 'center',
                        }}
                        className="text-xs font-mono"
                        aria-label={`Chunk at offset ${c.offset}`}
                      >
                        <span style={{ color: col.lc, fontSize: '0.6rem' }}>
                          {c.isFree ? 'F' : 'A'}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-4 mt-2 text-xs text-subtext0">
                  <span><span className="inline-block w-3 h-3 rounded mr-1" style={{ background: '#a6e3a144', border: '1px solid #a6e3a1' }} />Allocated</span>
                  <span><span className="inline-block w-3 h-3 rounded mr-1" style={{ background: '#89b4fa44', border: '1px solid #89b4fa' }} />Free</span>
                </div>
              </div>

              {/* Chunk list */}
              <div className="space-y-1">
                <div className="text-xs text-subtext0 font-bold mb-1">CHUNK LIST</div>
                {chunks.map((c, i) => {
                  const col = chunkColor(c);
                  return (
                    <button
                      key={i}
                      onClick={() => setSelected(c === selected ? null : c)}
                      className="w-full text-left px-2 py-1.5 rounded border text-xs font-mono hover:bg-surface0"
                      style={{
                        borderColor: selected === c ? col.border : col.border + '44',
                        background:  selected === c ? col.bg : undefined,
                      }}
                    >
                      <span style={{ color: col.lc }} className="font-bold mr-2">[{col.label}]</span>
                      <span className="text-subtext0">+0x{c.offset.toString(16).padStart(4,'0')}</span>
                      <span className="text-text mx-2">size=0x{c.size.toString(16)}</span>
                      <span className="text-subtext0 text-xs">
                        {c.flags.prevInUse ? 'P' : '_'}{c.flags.mmapped ? 'M' : '_'}{c.flags.nonMainArena ? 'N' : '_'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>

        {/* Detail panel */}
        {selected && (
          <div className="w-56 flex-shrink-0 border-l border-surface0 bg-mantle p-3 text-xs overflow-y-auto">
            <button onClick={() => setSelected(null)} className="text-subtext0 hover:text-text mb-2">✕</button>
            <div className="font-bold mb-2" style={{ color: chunkColor(selected).lc }}>
              {chunkColor(selected).label} CHUNK
            </div>
            <div className="space-y-1.5 font-mono">
              <div><span className="text-subtext0">offset: </span><span className="text-text">+0x{selected.offset.toString(16)}</span></div>
              <div><span className="text-subtext0">prev_size: </span><span className="text-text">0x{selected.prevSize.toString(16)}</span></div>
              <div><span className="text-subtext0">size: </span><span className="text-text">0x{selected.size.toString(16)} ({selected.size}B)</span></div>
              <div className="border-t border-surface0 pt-1.5">
                <span className="text-subtext0">PREV_INUSE: </span>
                <span className={selected.flags.prevInUse ? 'text-green' : 'text-red'}>
                  {selected.flags.prevInUse ? '1' : '0'}
                </span>
              </div>
              <div>
                <span className="text-subtext0">IS_MMAPPED: </span>
                <span>{selected.flags.mmapped ? '1' : '0'}</span>
              </div>
              <div>
                <span className="text-subtext0">NON_MAIN_ARENA: </span>
                <span>{selected.flags.nonMainArena ? '1' : '0'}</span>
              </div>
              {selected.isFree && (
                <div className="border-t border-surface0 pt-1.5">
                  <div className="text-blue font-bold mb-1">FREE CHUNK</div>
                  <div className="text-subtext0">fd ptr (first 8B of data):</div>
                  <div className="text-text break-all">{selected.data.slice(0, 23)}</div>
                </div>
              )}
              <div className="border-t border-surface0 pt-1.5">
                <div className="text-subtext0 mb-1">Data (first 32B):</div>
                <div className="text-text break-all leading-relaxed">{selected.data}</div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Hex dump toggle */}
      {hexDump && (
        <div className="flex-shrink-0 border-t border-surface0">
          <button
            onClick={() => setShowHex(h => !h)}
            className="w-full text-xs text-subtext0 hover:text-text py-1 bg-mantle"
          >
            {showHex ? '▾ Hide' : '▸ Show'} raw heap hex dump
          </button>
          {showHex && (
            <pre className="p-3 text-xs font-mono text-subtext1 bg-crust max-h-32 overflow-auto">
              {hexDump.slice(0, 4000)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};

export default HeapVisualizer;
