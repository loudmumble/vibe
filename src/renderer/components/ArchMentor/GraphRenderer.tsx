import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForceGraph2D from 'react-force-graph-2d';

interface GraphNode {
  id: string;
  label: string;
  fileType: string;
  sourceFile: string;
  community?: string | number;
  // ForceGraph internal fields (added at runtime)
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number;
  fy?: number;
  __bckgDimensions?: [number, number];
}

interface GraphEdge {
  source: string | GraphNode;
  target: string | GraphNode;
  relation: string;
  confidence: string;
}

interface GraphData {
  nodes: GraphNode[];
  links: GraphEdge[];
}

interface Props {
  onNodeClick?: (node: GraphNode) => void;
}

// Stable pastel color palette per community
const COMMUNITY_COLORS = [
  '#cba6f7', '#89b4fa', '#a6e3a1', '#f9e2af', '#f38ba8',
  '#94e2d5', '#fab387', '#b4befe', '#74c7ec', '#eba0ac',
];

const nodeColor = (node: GraphNode) => {
  if (node.community !== undefined && node.community !== null) {
    const idx = typeof node.community === 'number'
      ? node.community
      : parseInt(String(node.community), 10) || 0;
    return COMMUNITY_COLORS[idx % COMMUNITY_COLORS.length];
  }
  return '#6c7086'; // overlay0 fallback
};

export const GraphRenderer: React.FC<Props> = ({ onNodeClick }) => {
  const [graphData, setGraphData] = useState<GraphData>({ nodes: [], links: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set());
  const [hoveredNode, setHoveredNode] = useState<GraphNode | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [dimensions, setDimensions] = useState({ width: 600, height: 400 });

  // Observe container size for responsive canvas
  useEffect(() => {
    if (!containerRef.current) return;
    const ro = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      setDimensions({ width: Math.max(width, 200), height: Math.max(height, 200) });
    });
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  // Seed graph with god nodes on mount
  useEffect(() => {
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await window.electronAPI.graphifyGodNodes(30);
        if (!res.success) { setError(res.error || 'Failed to load nodes'); return; }
        const rawNodes = (res.graphifyGodNodesResult ?? []) as GraphNode[];
        setGraphData({ nodes: rawNodes, links: [] });
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  // Expand a node — fetch its neighborhood edges and merge new nodes/links
  const expandNode = useCallback(async (node: GraphNode) => {
    if (expandedNodes.has(node.id)) return;
    setExpandedNodes(prev => new Set(prev).add(node.id));
    try {
      const res = await window.electronAPI.graphifyExplain(node.id);
      if (!res.success || !res.graphifyExplainResult) return;
      const data = res.graphifyExplainResult as { node: GraphNode; neighbors: GraphEdge[] };
      const neighbors = data.neighbors ?? [];

      setGraphData(prev => {
        const existingIds = new Set(prev.nodes.map(n => n.id));
        const newNodes: GraphNode[] = [];
        neighbors.forEach(e => {
          const srcId = typeof e.source === 'string' ? e.source : (e.source as GraphNode).id;
          const tgtId = typeof e.target === 'string' ? e.target : (e.target as GraphNode).id;
          if (!existingIds.has(srcId)) { newNodes.push({ id: srcId, label: srcId, fileType: '', sourceFile: '' }); existingIds.add(srcId); }
          if (!existingIds.has(tgtId)) { newNodes.push({ id: tgtId, label: tgtId, fileType: '', sourceFile: '' }); existingIds.add(tgtId); }
        });
        // Dedupe links by source+target+relation
        const existingLinks = new Set(prev.links.map(l => {
          const s = typeof l.source === 'string' ? l.source : (l.source as GraphNode).id;
          const t = typeof l.target === 'string' ? l.target : (l.target as GraphNode).id;
          return `${s}→${t}`;
        }));
        const newLinks = neighbors.filter(e => {
          const s = typeof e.source === 'string' ? e.source : (e.source as GraphNode).id;
          const t = typeof e.target === 'string' ? e.target : (e.target as GraphNode).id;
          return !existingLinks.has(`${s}→${t}`);
        });
        return {
          nodes: [...prev.nodes, ...newNodes],
          links: [...prev.links, ...newLinks],
        };
      });
    } catch { /* silently skip failed expansions */ }
  }, [expandedNodes]);

  const handleNodeClick = useCallback((node: unknown) => {
    const n = node as GraphNode;
    expandNode(n);
    onNodeClick?.(n);
  }, [expandNode, onNodeClick]);

  const drawNode = useCallback((node: unknown, ctx: CanvasRenderingContext2D, globalScale: number) => {
    const n = node as GraphNode;
    const label = (n.label || n.id).split('/').pop() || n.id;
    const fontSize = Math.max(8, 12 / globalScale);
    ctx.font = `${fontSize}px monospace`;
    const textWidth = ctx.measureText(label).width;
    const bckgDimensions: [number, number] = [textWidth + 8, fontSize + 6];
    n.__bckgDimensions = bckgDimensions;

    const isHovered = hoveredNode?.id === n.id;
    const isExpanded = expandedNodes.has(n.id);

    // Node background
    ctx.fillStyle = nodeColor(n);
    ctx.globalAlpha = isHovered ? 1.0 : 0.85;
    const r = bckgDimensions[0] / 2;
    const h = bckgDimensions[1] / 2;
    ctx.beginPath();
    ctx.roundRect((n.x ?? 0) - r, (n.y ?? 0) - h, bckgDimensions[0], bckgDimensions[1], 3);
    ctx.fill();

    // Expanded ring
    if (isExpanded) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5 / globalScale;
      ctx.stroke();
    }

    ctx.globalAlpha = 1.0;
    ctx.fillStyle = '#1e1e2e';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, n.x ?? 0, n.y ?? 0);
  }, [hoveredNode, expandedNodes]);

  const nodePointerAreaPaint = useCallback((node: unknown, color: string, ctx: CanvasRenderingContext2D) => {
    const n = node as GraphNode;
    const dims = n.__bckgDimensions ?? [20, 14];
    ctx.fillStyle = color;
    ctx.fillRect((n.x ?? 0) - dims[0] / 2, (n.y ?? 0) - dims[1] / 2, dims[0], dims[1]);
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full text-subtext0 text-xs gap-2">
        <div className="w-3 h-3 border-2 border-mauve border-t-transparent rounded-full animate-spin" />
        Loading graph nodes…
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-full text-red text-xs text-center px-4">
        <div>
          <div className="text-lg mb-1">⚠</div>
          <div>{error}</div>
        </div>
      </div>
    );
  }

  return (
    <div ref={containerRef} className="relative w-full h-full">
      <div className="absolute top-2 left-2 z-10 text-[10px] text-subtext0 bg-surface0/80 rounded px-2 py-1 border border-surface1">
        {graphData.nodes.length} nodes · {graphData.links.length} edges · Click a node to expand
      </div>
      {hoveredNode && (
        <div className="absolute top-2 right-2 z-10 text-[10px] bg-surface0/90 border border-surface1 rounded px-2 py-1.5 max-w-[200px]">
          <div className="font-semibold text-text truncate">{hoveredNode.label || hoveredNode.id}</div>
          {hoveredNode.fileType && <div className="text-subtext0">{hoveredNode.fileType}</div>}
          {hoveredNode.community !== undefined && <div className="text-mauve/70">Community {hoveredNode.community}</div>}
        </div>
      )}
      <ForceGraph2D
        width={dimensions.width}
        height={dimensions.height}
        graphData={graphData}
        nodeCanvasObject={drawNode}
        nodePointerAreaPaint={nodePointerAreaPaint}
        onNodeClick={handleNodeClick}
        onNodeHover={node => setHoveredNode(node as GraphNode | null)}
        linkColor={() => 'rgba(108,112,134,0.4)'}
        linkWidth={1}
        linkDirectionalArrowLength={3}
        linkDirectionalArrowRelPos={1}
        backgroundColor="#1e1e2e"
        cooldownTicks={100}
      />
    </div>
  );
};
