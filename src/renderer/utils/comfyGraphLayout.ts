/**
 * comfyGraphLayout.ts — Pure parser & topological DAG auto-layout engine for ComfyUI
 * `workflow_api.json` graphs.
 *
 * Works completely offline (no ComfyUI server required) and powers Vibe's native
 * interactive node-and-wire canvas in both Desktop Media Studio and the full-screen
 * ComfyUI Graph tab.
 */

export type ComfyNodeCategory =
  | 'loader'
  | 'conditioning'
  | 'latent'
  | 'sampler'
  | 'decode'
  | 'output'
  | 'image'
  | 'other';

export interface ComfyGraphScalarInput {
  key: string;
  value: string | number | boolean;
  valueType: 'string' | 'number' | 'boolean';
  multiline: boolean;
}

export interface ComfyGraphLinkedInput {
  key: string;
  sourceNodeId: string;
  sourceSlot: number;
}

export interface ComfyLayoutNode {
  id: string;
  classType: string;
  title: string;
  category: ComfyNodeCategory;
  column: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
  linkedInputs: ComfyGraphLinkedInput[];
  scalarInputs: ComfyGraphScalarInput[];
  outputCount: number;
}

export interface ComfyLayoutEdge {
  id: string;
  fromNodeId: string;
  fromSlot: number;
  toNodeId: string;
  toInputKey: string;
  toInputIndex: number;
  color: string;
}

export interface ComfyParsedGraphLayout {
  nodes: ComfyLayoutNode[];
  edges: ComfyLayoutEdge[];
  bounds: { width: number; height: number };
}

export type ComfyGraphParseResult =
  | { ok: true; layout: ComfyParsedGraphLayout }
  | { ok: false; error: string };

const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_NODES = 500;

export const NODE_CARD_WIDTH = 248;
const NODE_HEADER_HEIGHT = 34;
const NODE_PORT_ROW_HEIGHT = 20;
const NODE_SCALAR_ROW_HEIGHT = 18;
const NODE_BASE_PADDING = 16;
const COLUMN_GAP = 84;
const ROW_GAP = 28;
const CANVAS_PAD = 32;

export function classifyComfyNode(classType: string): ComfyNodeCategory {
  const c = classType.toLowerCase();
  if (c.includes('save') || c.includes('preview') || c.includes('videocombine')) return 'output';
  if (c.includes('sampler')) return 'sampler';
  if (c.includes('clip') || c.includes('condition') || c.includes('controlnet')) return 'conditioning';
  if (c.includes('vaedecode') || c.includes('decode')) return 'decode';
  if (c.includes('latent') || c.includes('vaeencode') || c.includes('imgtovideo') || c.includes('imagetovideo')) {
    return 'latent';
  }
  if (c.includes('loader') || c.includes('loadimage') || c.includes('lora')) return 'loader';
  if (c.includes('image') || c.includes('upscale') || c.includes('rmbg') || c.includes('birefnet')) return 'image';
  return 'other';
}

export const CATEGORY_STYLE: Record<
  ComfyNodeCategory,
  { accent: string; badgeBg: string; border: string; label: string }
> = {
  loader: { accent: '#89b4fa', badgeBg: 'rgba(137, 180, 250, 0.16)', border: 'rgba(137, 180, 250, 0.45)', label: 'Loader' },
  conditioning: { accent: '#a6e3a1', badgeBg: 'rgba(166, 227, 161, 0.16)', border: 'rgba(166, 227, 161, 0.45)', label: 'Prompt / Cond' },
  latent: { accent: '#f9e2af', badgeBg: 'rgba(249, 226, 175, 0.16)', border: 'rgba(249, 226, 175, 0.45)', label: 'Latent' },
  sampler: { accent: '#cba6f7', badgeBg: 'rgba(203, 166, 247, 0.2)', border: 'rgba(203, 166, 247, 0.55)', label: 'Sampler' },
  decode: { accent: '#fab387', badgeBg: 'rgba(250, 179, 135, 0.16)', border: 'rgba(250, 179, 135, 0.45)', label: 'Decode' },
  output: { accent: '#f38ba8', badgeBg: 'rgba(243, 139, 168, 0.18)', border: 'rgba(243, 139, 168, 0.5)', label: 'Output' },
  image: { accent: '#94e2d5', badgeBg: 'rgba(148, 226, 213, 0.16)', border: 'rgba(148, 226, 213, 0.45)', label: 'Image' },
  other: { accent: '#89dceb', badgeBg: 'rgba(137, 220, 235, 0.14)', border: 'rgba(137, 220, 235, 0.35)', label: 'Node' },
};

function edgeColorForInput(inputKey: string): string {
  const k = inputKey.toLowerCase();
  if (k.includes('model')) return '#cba6f7';
  if (k.includes('clip')) return '#f9e2af';
  if (k.includes('vae')) return '#f38ba8';
  if (k.includes('positive') || k.includes('conditioning')) return '#a6e3a1';
  if (k.includes('negative')) return '#eba0ac';
  if (k.includes('latent') || k.includes('samples')) return '#fab387';
  if (k.includes('image') || k.includes('pixels') || k.includes('mask')) return '#89b4fa';
  return '#94e2d5';
}

/**
 * Parse a ComfyUI `workflow_api.json` string (or object) into a positioned DAG layout.
 */
export function parseAndLayoutComfyGraph(rawInput: string | Record<string, unknown>): ComfyGraphParseResult {
  let raw: unknown;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) return { ok: false, error: 'Workflow JSON is empty' };
    try {
      raw = JSON.parse(trimmed);
    } catch (err) {
      return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
  } else {
    raw = rawInput;
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Workflow must be a JSON object in ComfyUI API format' };
  }

  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.nodes) && Array.isArray(obj.links)) {
    return {
      ok: false,
      error: 'Detected ComfyUI UI format. Export via "Save (API Format)" or load a built-in workflow preset.',
    };
  }

  const entries = Object.entries(obj);
  if (entries.length === 0) return { ok: false, error: 'Workflow graph has no nodes' };
  if (entries.length > MAX_NODES) return { ok: false, error: `Workflow exceeds ${MAX_NODES} nodes` };

  const nodeMap = new Map<string, ComfyLayoutNode>();
  const rawEdges: Array<{
    fromNodeId: string;
    fromSlot: number;
    toNodeId: string;
    toInputKey: string;
    toInputIndex: number;
  }> = [];

  for (const [id, val] of entries) {
    if (RESERVED_IDS.has(id)) {
      return { ok: false, error: `Invalid reserved node ID "${id}"` };
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      return { ok: false, error: `Node "${id}" must be an object` };
    }
    const n = val as Record<string, unknown>;
    if (typeof n.class_type !== 'string' || !n.class_type.trim()) {
      return { ok: false, error: `Node "${id}" is missing a valid class_type` };
    }
    if (!n.inputs || typeof n.inputs !== 'object' || Array.isArray(n.inputs)) {
      return { ok: false, error: `Node "${id}" is missing an inputs object` };
    }

    const classType = n.class_type.trim();
    const rawTitle = n._meta && typeof n._meta === 'object' ? (n._meta as { title?: unknown }).title : undefined;
    const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : classType;
    const linkedInputs: ComfyGraphLinkedInput[] = [];
    const scalarInputs: ComfyGraphScalarInput[] = [];

    for (const [key, inputVal] of Object.entries(n.inputs as Record<string, unknown>)) {
      if (
        Array.isArray(inputVal) &&
        inputVal.length >= 2 &&
        typeof inputVal[0] === 'string' &&
        typeof inputVal[1] === 'number' &&
        Number.isFinite(inputVal[1])
      ) {
        const sourceNodeId = inputVal[0];
        const sourceSlot = Math.max(0, Math.floor(inputVal[1]));
        const idx = linkedInputs.length;
        linkedInputs.push({ key, sourceNodeId, sourceSlot });
        rawEdges.push({ fromNodeId: sourceNodeId, fromSlot: sourceSlot, toNodeId: id, toInputKey: key, toInputIndex: idx });
      } else if (typeof inputVal === 'string') {
        scalarInputs.push({
          key,
          value: inputVal,
          valueType: 'string',
          multiline: key === 'text' || key === 'prompt' || inputVal.length > 48 || inputVal.includes('\n'),
        });
      } else if (typeof inputVal === 'number' && Number.isFinite(inputVal)) {
        scalarInputs.push({ key, value: inputVal, valueType: 'number', multiline: false });
      } else if (typeof inputVal === 'boolean') {
        scalarInputs.push({ key, value: inputVal, valueType: 'boolean', multiline: false });
      }
    }

    const visibleScalars = Math.min(scalarInputs.length, 4);
    const height =
      NODE_HEADER_HEIGHT +
      NODE_BASE_PADDING +
      linkedInputs.length * NODE_PORT_ROW_HEIGHT +
      visibleScalars * NODE_SCALAR_ROW_HEIGHT +
      (scalarInputs.length > 4 ? 14 : 0);

    nodeMap.set(id, {
      id,
      classType,
      title,
      category: classifyComfyNode(classType),
      column: 0,
      row: 0,
      x: 0,
      y: 0,
      width: NODE_CARD_WIDTH,
      height: Math.max(76, height),
      linkedInputs,
      scalarInputs,
      outputCount: 1,
    });
  }

  // Filter edges to those whose source exists in the graph and record max output slots
  const edges: ComfyLayoutEdge[] = [];
  const deps = new Map<string, Set<string>>();
  for (const id of nodeMap.keys()) deps.set(id, new Set());

  for (const re of rawEdges) {
    const src = nodeMap.get(re.fromNodeId);
    if (!src) continue;
    src.outputCount = Math.max(src.outputCount, re.fromSlot + 1);
    deps.get(re.toNodeId)?.add(re.fromNodeId);
    edges.push({
      id: `${re.fromNodeId}:${re.fromSlot}->${re.toNodeId}.${re.toInputKey}`,
      fromNodeId: re.fromNodeId,
      fromSlot: re.fromSlot,
      toNodeId: re.toNodeId,
      toInputKey: re.toInputKey,
      toInputIndex: re.toInputIndex,
      color: edgeColorForInput(re.toInputKey),
    });
  }

  // Compute longest-path topological column (cycle-safe via visiting set)
  const memoCol = new Map<string, number>();
  const visiting = new Set<string>();
  const computeCol = (id: string): number => {
    const cached = memoCol.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0; // cycle breaker
    visiting.add(id);
    let maxParent = -1;
    for (const parentId of deps.get(id) ?? []) {
      if (parentId === id) continue;
      maxParent = Math.max(maxParent, computeCol(parentId));
    }
    visiting.delete(id);
    const col = maxParent + 1;
    memoCol.set(id, col);
    return col;
  };

  const columns = new Map<number, ComfyLayoutNode[]>();
  for (const node of nodeMap.values()) {
    const col = computeCol(node.id);
    node.column = col;
    const bucket = columns.get(col) ?? [];
    bucket.push(node);
    columns.set(col, bucket);
  }

  // Order nodes within each column by numeric ID (when numeric) else lexicographical
  const sortedColIndices = Array.from(columns.keys()).sort((a, b) => a - b);
  let maxX = 0;
  let maxY = 0;

  for (const colIdx of sortedColIndices) {
    const bucket = columns.get(colIdx)!;
    bucket.sort((a, b) => {
      const na = Number(a.id);
      const nb = Number(b.id);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return a.id.localeCompare(b.id);
    });

    let cursorY = CANVAS_PAD;
    const colX = CANVAS_PAD + colIdx * (NODE_CARD_WIDTH + COLUMN_GAP);
    bucket.forEach((node, rowIdx) => {
      node.row = rowIdx;
      node.x = colX;
      node.y = cursorY;
      cursorY += node.height + ROW_GAP;
      maxX = Math.max(maxX, node.x + node.width);
      maxY = Math.max(maxY, node.y + node.height);
    });
  }

  return {
    ok: true,
    layout: {
      nodes: Array.from(nodeMap.values()),
      edges,
      bounds: {
        width: Math.max(640, maxX + CANVAS_PAD),
        height: Math.max(360, maxY + CANVAS_PAD),
      },
    },
  };
}

/** Compute pixel anchor for a node's input port (left side). */
export function getInputPortPosition(node: ComfyLayoutNode, inputIndex: number): { x: number; y: number } {
  return {
    x: node.x,
    y: node.y + NODE_HEADER_HEIGHT + 12 + inputIndex * NODE_PORT_ROW_HEIGHT,
  };
}

/** Compute pixel anchor for a node's output port (right side). */
export function getOutputPortPosition(node: ComfyLayoutNode, slotIndex: number): { x: number; y: number } {
  const spacing = Math.min(20, Math.max(12, (node.height - NODE_HEADER_HEIGHT - 16) / Math.max(1, node.outputCount)));
  return {
    x: node.x + node.width,
    y: node.y + NODE_HEADER_HEIGHT + 12 + slotIndex * spacing,
  };
}
