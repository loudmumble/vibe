import React, { useState, useRef, useMemo, useEffect } from 'react';
import { useTargetStore } from '../../stores/targetStore';

interface CGNode {
  name:    string;
  address: string;
  calls:   string[];
  size:    number;
  // Layout
  x: number;
  y: number;
  col: number;
  row: number;
}

interface LayoutNode extends CGNode {}

const NODE_W  = 140;
const NODE_H  = 32;
const COL_GAP = 180;
const ROW_GAP = 48;
const PAD     = 40;

const CallGraphViewer: React.FC = () => {
  const [binaryPath, setBinaryPath]   = useState('');
  const [loading,    setLoading]      = useState(false);
  const [error,      setError]        = useState('');
  const [nodes,      setNodes]        = useState<LayoutNode[]>([]);
  const [selected,   setSelected]     = useState<LayoutNode | null>(null);
  const [filter,     setFilter]       = useState('');
  const [pan,        setPan]          = useState({ x: 0, y: 0 });
  const [scale,      setScale]        = useState(1.0);
  const svgRef = useRef<SVGSVGElement>(null);
  const isPanning = useRef(false);
  const lastPt    = useRef({ x: 0, y: 0 });
  const storeBinaryPath = useTargetStore(s => s.binaryPath);

  useEffect(() => {
    if (!binaryPath && storeBinaryPath) {
      setBinaryPath(storeBinaryPath);
    }
  }, [storeBinaryPath, binaryPath]);

  const formatAddress = (addr?: string) => {
    if (!addr) return '';
    return addr.startsWith('0x') ? addr : `0x${addr}`;
  };

  const analyze = async () => {
    if (!binaryPath.trim()) { setError('Enter a binary path'); return; }
    setLoading(true);
    setError('');
    setNodes([]);
    setSelected(null);
    setPan({ x: 0, y: 0 });
    setScale(1);

    try {
      const trimmedPath = binaryPath.trim();
      const r = await window.electronAPI.callgraphAnalyze(trimmedPath);
      if (!r.success) { setError(r.error ?? 'Analysis failed'); setLoading(false); return; }

      const rawNodes: { name: string; address: string; calls: string[]; size: number }[] = r.nodes ?? [];

      // Build column assignment (BFS from roots)
      const nameSet  = new Set(rawNodes.map(n => n.name));
      const callers  = new Map<string, Set<string>>();
      rawNodes.forEach(n => { n.calls.forEach(c => { if (!callers.has(c)) callers.set(c, new Set()); callers.get(c)!.add(n.name); }); });

      // Roots: not called by anyone, or named 'main'/'_start'
      const roots = rawNodes.filter(n => !callers.has(n.name) || n.name === 'main' || n.name === '_start');
      const colMap = new Map<string, number>();

      const assignCol = (name: string, col: number) => {
        if (colMap.has(name) && colMap.get(name)! >= col) return;
        colMap.set(name, col);
        const node = rawNodes.find(n => n.name === name);
        node?.calls.forEach(c => { if (nameSet.has(c)) assignCol(c, col + 1); });
      };

      roots.forEach(r => assignCol(r.name, 0));
      rawNodes.forEach(n => { if (!colMap.has(n.name)) colMap.set(n.name, 0); });

      // Assign rows within each column
      const colCounts = new Map<number, number>();
      const layoutNodes: LayoutNode[] = rawNodes.map(n => {
        const col = colMap.get(n.name) ?? 0;
        const row = colCounts.get(col) ?? 0;
        colCounts.set(col, row + 1);
        return {
          ...n,
          col,
          row,
          x: PAD + col * COL_GAP,
          y: PAD + row * ROW_GAP,
        };
      });

      setNodes(layoutNodes);
      const store = useTargetStore.getState();
      store.setTarget(trimmedPath);
      store.setSymbols(
        layoutNodes.map(n => ({
          name: n.name,
          address: formatAddress(n.address),
          size: n.size,
        })),
      );
    } catch (e: unknown) {
      setError((e instanceof Error ? e.message : String(e)));
    }

    setLoading(false);
  };

  const filteredNodes = useMemo(() => {
    if (!filter) return nodes;
    const lc = filter.toLowerCase();
    return nodes.filter(n => n.name.toLowerCase().includes(lc));
  }, [nodes, filter]);

  // Build edge list
  const edges = useMemo(() => {
    const list: { from: LayoutNode; to: LayoutNode }[] = [];
    const nodeMap = new Map(nodes.map(n => [n.name, n]));
    nodes.forEach(n => {
      n.calls.forEach(c => {
        const target = nodeMap.get(c);
        if (target) list.push({ from: n, to: target });
      });
    });
    return list;
  }, [nodes]);

  const nodeColor = (n: LayoutNode): string => {
    if (selected?.name === n.name)            return '#cba6f7';
    if (n.name === 'main' || n.name === '_start') return '#a6e3a1';
    if (selected?.calls.includes(n.name))     return '#89b4fa';
    if (selected && nodes.find(x => x.calls.includes(n.name) && selected.name === x.name)) return '#89b4fa';
    return '#585b70';
  };

  // Pan/zoom
  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    setScale(s => Math.max(0.3, Math.min(2.5, s - e.deltaY * 0.001)));
  };
  const onMouseDown = (e: React.MouseEvent) => {
    if ((e.target as SVGElement).closest('[data-node]')) return;
    isPanning.current = true;
    lastPt.current = { x: e.clientX, y: e.clientY };
  };
  const onMouseMove = (e: React.MouseEvent) => {
    if (!isPanning.current) return;
    setPan(p => ({ x: p.x + e.clientX - lastPt.current.x, y: p.y + e.clientY - lastPt.current.y }));
    lastPt.current = { x: e.clientX, y: e.clientY };
  };
  const onMouseUp = () => { isPanning.current = false; };

  // Curved edge path
  const edgePath = (from: LayoutNode, to: LayoutNode): string => {
    const x1 = from.x + NODE_W;
    const y1 = from.y + NODE_H / 2;
    const x2 = to.x;
    const y2 = to.y + NODE_H / 2;
    const cx  = (x1 + x2) / 2;
    return `M ${x1} ${y1} C ${cx} ${y1} ${cx} ${y2} ${x2} ${y2}`;
  };

  const highlightedEdge = (e: { from: LayoutNode; to: LayoutNode }): boolean => {
    if (!selected) return false;
    return e.from.name === selected.name || e.to.name === selected.name;
  };

  return (
    <div className="flex flex-col h-full bg-base text-text">
      {/* Header / controls */}
      <div className="px-3 py-2 bg-mantle border-b border-surface0 flex-shrink-0 space-y-2">
        <div className="flex items-center gap-2">
          <span className="font-bold text-sm text-mauve">📊 Call Graph</span>
          {nodes.length > 0 && (
            <span className="text-xs text-subtext0">
              {nodes.length} functions · {edges.length} calls
            </span>
          )}
        </div>
        <div className="flex gap-2">
          <input
            value={binaryPath}
            onChange={e => setBinaryPath(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && analyze()}
            placeholder="/path/to/binary"
            className="flex-1 bg-surface0 border border-surface1 rounded px-2 py-1 text-sm font-mono outline-none focus:border-mauve"
          />
          <button
            onClick={async () => {
              const r = await window.electronAPI.openFileDialog({ properties: ['openFile'] });
              if (!r.canceled && r.filePaths[0]) setBinaryPath(r.filePaths[0]);
            }}
            className="px-2 py-1 border border-surface1 rounded text-xs text-subtext0 hover:border-surface2"
          >
            …
          </button>
          <button
            onClick={analyze}
            disabled={loading || !binaryPath.trim()}
            className="px-3 py-1 bg-mauve/20 text-mauve border border-mauve/30 rounded text-xs hover:bg-mauve/30 disabled:opacity-50"
          >
            {loading ? '⏳' : 'Build Graph'}
          </button>
        </div>
        {nodes.length > 0 && (
          <input
            value={filter}
            onChange={e => setFilter(e.target.value)}
            placeholder="Filter functions…"
            className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-xs outline-none focus:border-mauve"
          />
        )}
      </div>

      {error && (
        <div className="mx-3 mt-2 text-xs text-red bg-red/10 border border-red/20 rounded px-2 py-1 flex-shrink-0">
          {error}
        </div>
      )}

      {/* SVG canvas */}
      <div className="flex-1 overflow-hidden relative" style={{ cursor: 'grab' }}>
        {nodes.length === 0 && !loading && !error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center text-subtext0 text-xs text-center p-8">
            <div className="text-3xl mb-3">📊</div>
            <div className="font-medium text-text mb-1">Function Call Graph</div>
            <div className="max-w-xs">
              Enter a binary path and click Build Graph to generate a visual call graph from objdump.
              Shows function call relationships with clickable nodes.
            </div>
            <div className="mt-2 text-subtext0/70">Scroll to zoom · Drag to pan · Click node to highlight</div>
          </div>
        )}

        <svg
          ref={svgRef}
          width="100%"
          height="100%"
          onWheel={onWheel}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={onMouseUp}
          onMouseLeave={onMouseUp}
        >
          <defs>
            <marker id="arrowhead" markerWidth="6" markerHeight="4" refX="6" refY="2" orient="auto">
              <polygon points="0 0, 6 2, 0 4" fill="#585b70" />
            </marker>
            <marker id="arrowhead-hi" markerWidth="6" markerHeight="4" refX="6" refY="2" orient="auto">
              <polygon points="0 0, 6 2, 0 4" fill="#cba6f7" />
            </marker>
          </defs>

          <g transform={`translate(${pan.x},${pan.y}) scale(${scale})`}>
            {/* Edges */}
            {edges.map((e, i) => {
              const hi = highlightedEdge(e);
              return (
                <path
                  key={i}
                  d={edgePath(e.from, e.to)}
                  fill="none"
                  stroke={hi ? '#cba6f7' : '#313244'}
                  strokeWidth={hi ? 1.5 : 0.75}
                  markerEnd={hi ? 'url(#arrowhead-hi)' : 'url(#arrowhead)'}
                  opacity={!selected || hi ? 1 : 0.2}
                />
              );
            })}

            {/* Nodes — filtered */}
            {(filter ? filteredNodes : nodes).map((n, i) => {
              const col = nodeColor(n);
              return (
                <g
                  key={i}
                  data-node="1"
                  transform={`translate(${n.x},${n.y})`}
                  onClick={() => {
                    const next = n === selected ? null : n;
                    setSelected(next);
                    useTargetStore.getState().selectFunction(
                      next ? { name: next.name, address: formatAddress(next.address) || undefined } : null,
                    );
                  }}
                  style={{ cursor: 'pointer' }}
                >
                  <rect
                    width={NODE_W}
                    height={NODE_H}
                    rx={4}
                    fill={col + '22'}
                    stroke={col}
                    strokeWidth={selected?.name === n.name ? 1.5 : 0.75}
                  />
                  <text
                    x={4}
                    y={NODE_H / 2 + 4}
                    fill={col}
                    fontSize={10}
                    fontFamily="monospace"
                  >
                    {n.name.length > 18 ? n.name.slice(0, 16) + '…' : n.name}
                  </text>
                  {n.address && (
                    <text x={NODE_W - 4} y={NODE_H - 4} fill={col + '88'} fontSize={7} fontFamily="monospace" textAnchor="end">
                      {n.address}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>

        {/* Zoom controls */}
        <div className="absolute bottom-3 right-3 flex flex-col gap-1">
          <button onClick={() => setScale(s => Math.min(2.5, s + 0.1))} className="w-7 h-7 bg-surface0 border border-surface1 rounded text-subtext1 hover:text-text text-xs">+</button>
          <button onClick={() => setScale(1)} className="w-7 h-7 bg-surface0 border border-surface1 rounded text-subtext1 hover:text-text text-xs" title="Reset zoom">1x</button>
          <button onClick={() => setScale(s => Math.max(0.3, s - 0.1))} className="w-7 h-7 bg-surface0 border border-surface1 rounded text-subtext1 hover:text-text text-xs">-</button>
        </div>

        {/* Selected info */}
        {selected && (
          <div className="absolute top-3 left-3 bg-mantle border border-surface0 rounded-lg p-3 text-xs max-w-48 shadow-lg">
            <div className="font-bold text-mauve mb-1 font-mono truncate">{selected.name}</div>
            <div className="text-subtext0">@ 0x{selected.address}</div>
            <div className="text-subtext0">{selected.calls.length} call(s)</div>
            {selected.calls.length > 0 && (
              <div className="mt-1">
                <div className="text-subtext0 mb-0.5">Calls:</div>
                {selected.calls.slice(0, 6).map(c => (
                  <div key={c} className="text-blue font-mono truncate">→ {c}</div>
                ))}
                {selected.calls.length > 6 && <div className="text-subtext0">+{selected.calls.length - 6} more</div>}
              </div>
            )}
            <div className="mt-2 flex items-center gap-2">
              <button
                onClick={() => {
                  const store = useTargetStore.getState();
                  if (binaryPath.trim()) store.setTarget(binaryPath.trim());
                  const bp = formatAddress(selected.address) || selected.name;
                  store.addBreakpoint(bp);
                  window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'debugger', target: 'bottom' } }));
                }}
                className="px-2 py-0.5 rounded bg-peach/20 text-peach border border-peach/30 hover:bg-peach/30 text-[11px]"
              >
                🐞 Break in GDB
              </button>
              <button onClick={() => setSelected(null)} className="text-subtext0 hover:text-text">✕</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default CallGraphViewer;
