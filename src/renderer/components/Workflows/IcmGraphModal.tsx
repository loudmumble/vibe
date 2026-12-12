import React, { useEffect, useMemo, useRef, useState } from 'react';
import ForceGraph2D from 'react-force-graph-2d';
import type { IcmGraphData, IcmGraphEdge, IcmGraphNode } from '../../../main/orchestrator/icm-types';

export type IcmGraphNodeView = IcmGraphNode;
export type IcmGraphEdgeView = IcmGraphEdge;
export type IcmGraphViewData = IcmGraphData;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const LAYER_COLORS: Record<string, string> = {
  L0: '#cba6f7', // mauve (AGENTS.md)
  L1: '#89b4fa', // blue (root CONTEXT.md)
  L2: '#94e2d5', // teal (stage CONTEXT.md)
  L3: '#f9e2af', // yellow (references / _templates / _tools)
  L4: '#a6e3a1', // green (output)
  file: '#cdd6f4',
};

interface IcmGraphModalProps {
  graph: IcmGraphData;
  cwd: string;
  onClose: () => void;
  onOpenFile?: (relPath: string) => void;
}

const IcmGraphModal: React.FC<IcmGraphModalProps> = ({
  graph,
  cwd,
  onClose,
  onOpenFile,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      const width = Math.max(0, Math.floor(rect.width));
      const height = Math.max(0, Math.floor(rect.height));
      setDimensions((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };

    updateSize();

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateSize);
      return () => window.removeEventListener('resize', updateSize);
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = Math.max(0, Math.floor(entry.contentRect.width));
        const height = Math.max(0, Math.floor(entry.contentRect.height));
        setDimensions((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const graphData = useMemo(
    () => ({
      nodes: graph.nodes.map((n) => ({ ...n })),
      links: graph.links.map((l) => ({ ...l })),
    }),
    [graph],
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
      <div className="bg-base border border-surface2 rounded-xl shadow-2xl w-full max-w-5xl h-[80vh] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between px-4 py-2.5 bg-mantle border-b border-surface0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-sm font-semibold text-teal">🕸️ ICM Workspace Link Graph (Offline)</span>
            <span className="text-[10px] font-mono text-subtext0 truncate">{cwd}</span>
            {graph.brokenCount > 0 ? (
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-red/20 text-red border border-red/30">
                {graph.brokenCount} broken
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-green/20 text-green border border-green/30">
                0 broken
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1 rounded text-xs bg-surface1 text-text hover:bg-surface2 transition-colors"
          >
            ✕ Close
          </button>
        </div>

        {/* Legend bar */}
        <div className="flex items-center gap-3 px-4 py-1.5 bg-surface0/50 border-b border-surface0 text-[10px] text-subtext0 flex-wrap">
          {Object.entries(LAYER_COLORS).map(([layer, color]) => (
            <span key={layer} className="flex items-center gap-1">
              <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ backgroundColor: color }} />
              {layer === 'L0' ? 'L0 Entry (AGENTS.md)' :
                layer === 'L1' ? 'L1 Root CONTEXT' :
                layer === 'L2' ? 'L2 Stage CONTEXT' :
                layer === 'L3' ? 'L3 Factory' :
                layer === 'L4' ? 'L4 Output' : 'Markdown File'}
            </span>
          ))}
          <span className="ml-auto font-mono text-overlay1">
            {graph.summary || `${graph.nodes.length} nodes · ${graph.links.length} links`}
          </span>
        </div>

        {/* Canvas */}
        <div ref={containerRef} className="flex-1 relative bg-crust overflow-hidden">
          {graph.nodes.length === 0 ? (
            <div className="h-full flex items-center justify-center text-xs text-subtext0">
              No markdown nodes found in this workspace yet. Run /icm.build to scaffold an ICM workspace.
            </div>
          ) : dimensions.width > 0 && dimensions.height > 0 ? (
            <ForceGraph2D
              width={dimensions.width}
              height={dimensions.height}
              graphData={graphData}
              backgroundColor="#11111b"
              nodeLabel={(node) => {
                const n = node as IcmGraphNode;
                const safeId = escapeHtml(n.id ?? '');
                const safeDesc = n.description ? ` — ${escapeHtml(n.description)}` : '';
                return `${safeId}${safeDesc}`;
              }}
              nodeColor={(node) => {
                const n = node as IcmGraphNode;
                return n.broken ? '#f38ba8' : (LAYER_COLORS[n.layer] ?? LAYER_COLORS.file);
              }}
              nodeRelSize={5}
              linkColor={(link) => ((link as IcmGraphEdge).broken ? '#f38ba8' : 'rgba(148, 226, 213, 0.35)')}
              linkDirectionalArrowLength={4}
              linkDirectionalArrowRelPos={1}
              onNodeClick={(node) => {
                const n = node as IcmGraphNode;
                if (onOpenFile && n.id) {
                  onOpenFile(n.id);
                }
              }}
              nodeCanvasObjectMode={() => 'after'}
              nodeCanvasObject={(node, ctx, globalScale) => {
                const n = node as IcmGraphNode & { x?: number; y?: number };
                if (typeof n.x !== 'number' || typeof n.y !== 'number') return;
                const fontSize = Math.max(9 / globalScale, 3);
                ctx.font = `${fontSize}px monospace`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'top';
                ctx.fillStyle = '#cdd6f4';
                ctx.fillText(n.label, n.x, n.y + 6);
              }}
            />
          ) : null}
        </div>

        {/* Broken links footer */}
        {graph.brokenLinks.length > 0 && (
          <div className="max-h-28 overflow-y-auto px-4 py-2 bg-red/10 border-t border-red/30 text-[11px] font-mono text-red space-y-0.5">
            <div className="font-semibold">Broken links / missing reference inputs:</div>
            {graph.brokenLinks.map((b, i) => (
              <div key={i} className="truncate">{b}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default IcmGraphModal;
