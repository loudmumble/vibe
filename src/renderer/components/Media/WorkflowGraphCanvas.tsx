import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CATEGORY_STYLE,
  getInputPortPosition,
  getOutputPortPosition,
  parseAndLayoutComfyGraph,
  type ComfyLayoutNode,
} from '../../utils/comfyGraphLayout';

export interface WorkflowGraphCanvasProps {
  /** Raw ComfyUI workflow_api.json string. */
  rawJson: string;
  /** Active parameter overrides keyed by `${nodeId}.${inputKey}`. */
  overrides: Record<string, string | number | boolean>;
  /** Called whenever a user edits a node parameter in the inspector. */
  onOverrideChange?: (compoundKey: string, value: string | number | boolean) => void;
  /** Currently executing node ID from live ComfyUI progress events (highlights active node). */
  activeNodeId?: string | null;
  /** Compact height mode for right-sidebar embedding vs full-height center tab. */
  compact?: boolean;
  /** Optional action to expand the canvas into the full-screen center ComfyUI Graph tab. */
  onOpenFullTab?: () => void;
}

/**
 * WorkflowGraphCanvas — Vibe-native interactive ComfyUI node-and-wire visual editor.
 * Supports pan, zoom, draggable nodes, live execution highlighting, and click-to-edit
 * node parameter inspection completely offline in Vibe's Catppuccin theme.
 */
export const WorkflowGraphCanvas: React.FC<WorkflowGraphCanvasProps> = ({
  rawJson,
  overrides,
  onOverrideChange,
  activeNodeId,
  compact = false,
  onOpenFullTab,
}) => {
  const parsed = useMemo(() => parseAndLayoutComfyGraph(rawJson), [rawJson]);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(compact ? 0.68 : 0.9);
  const [pan, setPan] = useState({ x: 12, y: 12 });
  const [nodeOffsets, setNodeOffsets] = useState<Record<string, { dx: number; dy: number }>>({});
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  const dragModeRef = useRef<
    | null
    | { kind: 'pan'; startX: number; startY: number; origPanX: number; origPanY: number }
    | { kind: 'node'; nodeId: string; startX: number; startY: number; origDx: number; origDy: number }
  >(null);

  // Reset custom drag offsets & stale selection when graph topology changes
  const graphSignature = useMemo(() => {
    if (!parsed.ok) return '';
    return parsed.layout.nodes.map((n) => n.id).join(',');
  }, [parsed]);

  useEffect(() => {
    setNodeOffsets({});
    setSelectedNodeId((prev) => {
      if (!parsed.ok || !prev) return null;
      return parsed.layout.nodes.some((n) => n.id === prev) ? prev : null;
    });
  }, [graphSignature, parsed]);

  const fitView = useCallback(() => {
    if (!parsed.ok || !viewportRef.current) return;
    const rect = viewportRef.current.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    const scaleX = (rect.width - 24) / parsed.layout.bounds.width;
    const scaleY = (rect.height - 24) / parsed.layout.bounds.height;
    const nextZoom = Math.max(0.35, Math.min(1.15, Math.min(scaleX, scaleY)));
    setZoom(Number(nextZoom.toFixed(2)));
    setPan({ x: 12, y: 12 });
  }, [parsed]);

  useEffect(() => {
    if (parsed.ok) {
      fitView();
    }
  }, [graphSignature, fitView, parsed.ok]);

  const positionedNodes = useMemo<ComfyLayoutNode[]>(() => {
    if (!parsed.ok) return [];
    return parsed.layout.nodes.map((n) => {
      const off = nodeOffsets[n.id];
      if (!off) return n;
      return { ...n, x: n.x + off.dx, y: n.y + off.dy };
    });
  }, [parsed, nodeOffsets]);

  const nodeById = useMemo(() => {
    const map = new Map<string, ComfyLayoutNode>();
    for (const n of positionedNodes) map.set(n.id, n);
    return map;
  }, [positionedNodes]);

  const selectedNode = selectedNodeId ? nodeById.get(selectedNodeId) ?? null : null;

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('[data-comfy-node-card="1"]')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragModeRef.current = {
      kind: 'pan',
      startX: e.clientX,
      startY: e.clientY,
      origPanX: pan.x,
      origPanY: pan.y,
    };
  };

  const handleNodePointerDown = (e: React.PointerEvent<HTMLDivElement>, nodeId: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setSelectedNodeId(nodeId);
    const cur = nodeOffsets[nodeId] ?? { dx: 0, dy: 0 };
    viewportRef.current?.setPointerCapture(e.pointerId);
    dragModeRef.current = {
      kind: 'node',
      nodeId,
      startX: e.clientX,
      startY: e.clientY,
      origDx: cur.dx,
      origDy: cur.dy,
    };
  };

  const dragRafRef = useRef<number | null>(null);
  const pendingDragEventRef = useRef<{ clientX: number; clientY: number } | null>(null);

  const flushDragFrame = () => {
    dragRafRef.current = null;
    const mode = dragModeRef.current;
    const pt = pendingDragEventRef.current;
    if (!mode || !pt) return;
    if (mode.kind === 'pan') {
      setPan({
        x: mode.origPanX + (pt.clientX - mode.startX),
        y: mode.origPanY + (pt.clientY - mode.startY),
      });
    } else {
      const dx = mode.origDx + (pt.clientX - mode.startX) / zoom;
      const dy = mode.origDy + (pt.clientY - mode.startY) / zoom;
      setNodeOffsets((prev) => ({ ...prev, [mode.nodeId]: { dx, dy } }));
    }
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragModeRef.current) return;
    pendingDragEventRef.current = { clientX: e.clientX, clientY: e.clientY };
    if (dragRafRef.current === null) {
      dragRafRef.current = window.requestAnimationFrame(flushDragFrame);
    }
  };

  const handleViewportPointerUp = () => {
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    if (dragModeRef.current && pendingDragEventRef.current) {
      flushDragFrame();
    }
    dragModeRef.current = null;
    pendingDragEventRef.current = null;
  };

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 4) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 0.91;
      setZoom((z) => Number(Math.max(0.25, Math.min(2.0, z * factor)).toFixed(2)));
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onNativeWheel);
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
    };
  }, [parsed.ok]);

  if (!parsed.ok) {
    return (
      <div className="rounded-lg border border-surface1 bg-mantle/60 p-3 text-[11px] text-subtext0 flex items-center justify-between gap-2">
        <span>🕸️ {parsed.error}</span>
        {onOpenFullTab && (
          <button
            type="button"
            onClick={onOpenFullTab}
            className="px-2 py-0.5 rounded bg-mauve/20 text-mauve hover:bg-mauve/30 shrink-0"
          >
            Open ComfyUI Graph Tab
          </button>
        )}
      </div>
    );
  }

  const { edges, bounds } = parsed.layout;

  return (
    <div className={`flex flex-col rounded-lg border border-surface1 bg-crust overflow-hidden ${compact ? '' : 'h-full'}`}>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 bg-mantle border-b border-surface0 text-[11px] shrink-0">
        <div className="flex items-center gap-2 text-subtext0">
          <span className="font-medium text-text">🕸️ Visual Node Graph</span>
          <span>
            {positionedNodes.length} nodes · {edges.length} wires
          </span>
          {activeNodeId && (
            <span className="px-1.5 py-0.5 rounded bg-green/20 text-green text-[10px] animate-pulse">
              ▶ Node #{activeNodeId}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setZoom((z) => Number(Math.max(0.25, z - 0.12).toFixed(2)))}
            className="px-1.5 py-0.5 rounded bg-surface0 text-subtext1 hover:text-text"
            title="Zoom out"
          >
            −
          </button>
          <span className="w-10 text-center text-[10px] text-subtext0">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => setZoom((z) => Number(Math.min(2.0, z + 0.12).toFixed(2)))}
            className="px-1.5 py-0.5 rounded bg-surface0 text-subtext1 hover:text-text"
            title="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => {
              setNodeOffsets({});
              fitView();
            }}
            className="px-1.5 py-0.5 rounded bg-surface0 text-subtext1 hover:text-text"
            title="Fit and reset node positions"
          >
            Fit
          </button>
          {onOpenFullTab && (
            <button
              type="button"
              onClick={onOpenFullTab}
              className="px-2 py-0.5 rounded bg-mauve/25 text-mauve hover:bg-mauve/35 font-medium"
              title="Open full-screen Visual Graph & Live ComfyUI tab in center editor"
            >
              ⤢ Expand
            </button>
          )}
        </div>
      </div>

      {/* Canvas + optional Node Inspector */}
      <div className={`flex min-h-0 ${compact ? 'flex-col' : 'flex-1 flex-row'}`}>
        <div
          ref={viewportRef}
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onPointerCancel={handleViewportPointerUp}
          className={`relative overflow-hidden select-none cursor-grab active:cursor-grabbing ${
            compact ? 'h-64 w-full' : 'flex-1 h-full'
          }`}
          style={{
            backgroundImage: 'radial-gradient(rgba(147, 153, 178, 0.22) 1px, transparent 1px)',
            backgroundSize: `${Math.max(12, Math.round(20 * zoom))}px ${Math.max(12, Math.round(20 * zoom))}px`,
            backgroundPosition: `${pan.x}px ${pan.y}px`,
          }}
        >
          <div
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
              width: bounds.width,
              height: bounds.height,
              position: 'relative',
            }}
          >
            {/* Wire layer */}
            <svg
              width={bounds.width + 800}
              height={bounds.height + 800}
              className="absolute top-0 left-0 pointer-events-none overflow-visible"
            >
              {edges.map((edge) => {
                const fromNode = nodeById.get(edge.fromNodeId);
                const toNode = nodeById.get(edge.toNodeId);
                if (!fromNode || !toNode) return null;
                const p1 = getOutputPortPosition(fromNode, edge.fromSlot);
                const p2 = getInputPortPosition(toNode, edge.toInputIndex);
                const dx = Math.max(48, Math.abs(p2.x - p1.x) * 0.45);
                const d = `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`;
                const highlighted =
                  selectedNodeId === edge.fromNodeId ||
                  selectedNodeId === edge.toNodeId ||
                  activeNodeId === edge.fromNodeId ||
                  activeNodeId === edge.toNodeId;
                return (
                  <path
                    key={edge.id}
                    d={d}
                    fill="none"
                    stroke={edge.color}
                    strokeWidth={highlighted ? 2.6 : 1.8}
                    strokeOpacity={highlighted ? 0.95 : 0.62}
                  />
                );
              })}
            </svg>

            {/* Node cards */}
            {positionedNodes.map((node) => {
              const style = CATEGORY_STYLE[node.category];
              const isSelected = selectedNodeId === node.id;
              const isExecuting = activeNodeId === node.id;
              return (
                <div
                  key={node.id}
                  data-comfy-node-card="1"
                  onPointerDown={(e) => handleNodePointerDown(e, node.id)}
                  style={{
                    position: 'absolute',
                    left: node.x,
                    top: node.y,
                    width: node.width,
                    minHeight: node.height,
                    borderColor: isExecuting
                      ? '#a6e3a1'
                      : isSelected
                        ? '#cba6f7'
                        : style.border,
                    boxShadow: isExecuting
                      ? '0 0 0 2px rgba(166, 227, 161, 0.45), 0 8px 20px rgba(0,0,0,0.4)'
                      : isSelected
                        ? '0 0 0 2px rgba(203, 166, 247, 0.45), 0 8px 20px rgba(0,0,0,0.4)'
                        : '0 4px 12px rgba(0,0,0,0.32)',
                  }}
                  className="rounded-lg border bg-mantle/95 text-[11px] cursor-move transition-shadow"
                >
                  {/* Header */}
                  <div
                    className="flex items-center justify-between gap-1 px-2.5 py-1.5 rounded-t-[7px] border-b border-surface0"
                    style={{ backgroundColor: style.badgeBg }}
                  >
                    <span className="font-semibold text-text truncate" title={`${node.title} (${node.classType})`}>
                      {node.title}
                    </span>
                    <span
                      className="text-[9px] font-mono px-1 py-0.2 rounded shrink-0"
                      style={{ color: style.accent, backgroundColor: 'rgba(17, 17, 27, 0.55)' }}
                    >
                      #{node.id}
                    </span>
                  </div>

                  {/* Body: linked input ports + compact scalar summary */}
                  <div className="px-2.5 py-1.5 space-y-0.5">
                    {node.linkedInputs.map((inp) => (
                      <div key={inp.key} className="flex items-center gap-1.5 h-[20px] text-[10px] text-subtext1">
                        <span className="w-2 h-2 rounded-full -ml-3.5 shrink-0 border border-crust" style={{ backgroundColor: style.accent }} />
                        <span className="truncate font-mono">{inp.key}</span>
                        <span className="ml-auto text-[9px] text-overlay1">← #{inp.sourceNodeId}</span>
                      </div>
                    ))}
                    {node.scalarInputs.slice(0, 4).map((sc) => {
                      const compoundKey = `${node.id}.${sc.key}`;
                      const curVal = overrides[compoundKey] ?? sc.value;
                      const preview = String(curVal).replace(/\s+/g, ' ');
                      return (
                        <div key={sc.key} className="flex items-center justify-between gap-2 h-[18px] text-[10px]">
                          <span className="text-overlay1 font-mono shrink-0">{sc.key}</span>
                          <span className="text-text truncate" title={preview}>
                            {preview.length > 26 ? `${preview.slice(0, 26)}…` : preview}
                          </span>
                        </div>
                      );
                    })}
                    {node.scalarInputs.length > 4 && (
                      <div className="text-[9px] text-overlay0 italic">
                        +{node.scalarInputs.length - 4} more inputs (click node to edit)
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Selected Node Parameter Inspector */}
        {selectedNode && (
          <div
            className={`bg-mantle border-surface0 p-2.5 overflow-y-auto space-y-2 ${
              compact ? 'border-t max-h-48' : 'border-l w-72 shrink-0'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-mauve truncate">
                  [{selectedNode.id}] {selectedNode.title}
                </div>
                <div className="text-[10px] text-overlay1 font-mono truncate">{selectedNode.classType}</div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedNodeId(null)}
                className="text-subtext0 hover:text-text px-1 text-xs"
                title="Close node inspector"
              >
                ×
              </button>
            </div>

            {selectedNode.scalarInputs.length === 0 ? (
              <p className="text-[10px] text-subtext0 italic">This node only has wired inputs (no editable scalar parameters).</p>
            ) : (
              <div className="space-y-1.5">
                {selectedNode.scalarInputs.map((sc) => {
                  const key = `${selectedNode.id}.${sc.key}`;
                  const val = overrides[key] ?? sc.value;
                  return (
                    <label key={key} className="block">
                      <span className="text-[10px] text-subtext0 font-mono">{sc.key}</span>
                      {sc.valueType === 'boolean' ? (
                        <input
                          type="checkbox"
                          checked={Boolean(val)}
                          disabled={!onOverrideChange}
                          onChange={(e) => onOverrideChange?.(key, e.target.checked)}
                          className="ml-2 accent-mauve"
                        />
                      ) : sc.multiline ? (
                        <textarea
                          rows={2}
                          value={String(val)}
                          readOnly={!onOverrideChange}
                          onChange={(e) => onOverrideChange?.(key, e.target.value)}
                          className="input text-[11px] w-full mt-0.5"
                        />
                      ) : (
                        <input
                          type={sc.valueType === 'number' ? 'number' : 'text'}
                          value={String(val)}
                          readOnly={!onOverrideChange}
                          onChange={(e) =>
                            onOverrideChange?.(
                              key,
                              sc.valueType === 'number' ? Number(e.target.value) : e.target.value,
                            )
                          }
                          className="input text-[11px] w-full mt-0.5"
                        />
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
