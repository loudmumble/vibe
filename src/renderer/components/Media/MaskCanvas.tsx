import React, { useEffect, useRef, useState } from 'react';

interface MaskCanvasProps {
  imageDataUrl: string;
  onMaskChange: (maskPngBase64: string) => void;
}

/**
 * Interactive HTML5 Canvas mask painter for ComfyUI Inpainting.
 * Painted strokes render semi-transparent magenta over the image and export as a
 * ComfyUI-compatible alpha mask PNG (transparent alpha=0 = inpaint region,
 * opaque alpha=255 = keep region, matching LoadImage's 1.0 - alpha mask output).
 */
const MAX_UNDO_SNAPSHOTS = 20;
const MAX_UNDO_BYTES = 64 * 1024 * 1024; // 64 MiB total undo memory cap

export const MaskCanvas: React.FC<MaskCanvasProps> = ({ imageDataUrl, onMaskChange }) => {
  const imgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const lastPtRef = useRef<{ x: number; y: number } | null>(null);
  const undoStackRef = useRef<ImageData[]>([]);
  const undoBytesRef = useRef(0);

  const [brushSize, setBrushSize] = useState(32);
  const [tool, setTool] = useState<'brush' | 'erase'>('brush');
  const [dims, setDims] = useState<{ w: number; h: number }>({ w: 512, h: 512 });

  const exportMask = () => {
    const maskCanvas = maskCanvasRef.current;
    if (!maskCanvas) return;
    // Build ComfyUI alpha mask: transparent (alpha=0) where painted to inpaint,
    // opaque (alpha=255) where untouched to keep (ComfyUI LoadImage outputs mask = 1 - alpha).
    const out = document.createElement('canvas');
    out.width = maskCanvas.width;
    out.height = maskCanvas.height;
    const octx = out.getContext('2d');
    const mctx = maskCanvas.getContext('2d');
    if (!octx || !mctx) return;

    const src = mctx.getImageData(0, 0, maskCanvas.width, maskCanvas.height);
    const dst = octx.createImageData(maskCanvas.width, maskCanvas.height);
    let hasPaintedPixel = false;
    for (let i = 0; i < src.data.length; i += 4) {
      const alpha = src.data[i + 3];
      if (alpha > 10) {
        hasPaintedPixel = true;
        dst.data[i] = 255;
        dst.data[i + 1] = 255;
        dst.data[i + 2] = 255;
        dst.data[i + 3] = 0;
      } else {
        dst.data[i] = 0;
        dst.data[i + 1] = 0;
        dst.data[i + 2] = 0;
        dst.data[i + 3] = 255;
      }
    }
    if (!hasPaintedPixel) {
      onMaskChange('');
      return;
    }
    octx.putImageData(dst, 0, 0);
    onMaskChange(out.toDataURL('image/png'));
  };

  useEffect(() => {
    if (!imageDataUrl) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const w = img.naturalWidth || 512;
      const h = img.naturalHeight || 512;
      setDims({ w, h });
      const imgC = imgCanvasRef.current;
      const maskC = maskCanvasRef.current;
      if (!imgC || !maskC) return;
      imgC.width = w;
      imgC.height = h;
      maskC.width = w;
      maskC.height = h;
      const ictx = imgC.getContext('2d');
      const mctx = maskC.getContext('2d');
      if (ictx) {
        ictx.clearRect(0, 0, w, h);
        ictx.drawImage(img, 0, 0, w, h);
      }
      if (mctx) {
        mctx.clearRect(0, 0, w, h);
      }
      undoStackRef.current = [];
      undoBytesRef.current = 0;
      onMaskChange('');
    };
    img.src = imageDataUrl;
    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
    };
  }, [imageDataUrl]);

  const toCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = maskCanvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const pushUndoSnapshot = () => {
    const c = maskCanvasRef.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const snap = ctx.getImageData(0, 0, c.width, c.height);
    const snapBytes = snap.data.byteLength;
    if (snapBytes > MAX_UNDO_BYTES) {
      // Single frame exceeds memory budget; avoid retaining unbounded snapshots
      undoStackRef.current = [];
      undoBytesRef.current = 0;
      return;
    }
    while (
      undoStackRef.current.length >= MAX_UNDO_SNAPSHOTS ||
      undoBytesRef.current + snapBytes > MAX_UNDO_BYTES
    ) {
      const evicted = undoStackRef.current.shift();
      if (!evicted) break;
      undoBytesRef.current = Math.max(0, undoBytesRef.current - evicted.data.byteLength);
    }
    undoStackRef.current.push(snap);
    undoBytesRef.current += snapBytes;
  };

  const drawSegment = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const ctx = maskCanvasRef.current?.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = brushSize;
    if (tool === 'erase') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0,0,0,1)';
    } else {
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = 'rgba(243, 139, 168, 0.72)';
    }
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.restore();
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pushUndoSnapshot();
    drawingRef.current = true;
    const pt = toCanvasCoords(e);
    lastPtRef.current = pt;
    drawSegment(pt, { x: pt.x + 0.1, y: pt.y + 0.1 });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !lastPtRef.current) return;
    const pt = toCanvasCoords(e);
    drawSegment(lastPtRef.current, pt);
    lastPtRef.current = pt;
  };

  const handlePointerUp = () => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    lastPtRef.current = null;
    exportMask();
  };

  const handleUndo = () => {
    const c = maskCanvasRef.current;
    const ctx = c?.getContext('2d');
    const snap = undoStackRef.current.pop();
    if (!c || !ctx || !snap) return;
    undoBytesRef.current = Math.max(0, undoBytesRef.current - snap.data.byteLength);
    ctx.putImageData(snap, 0, 0);
    exportMask();
  };

  const handleClear = () => {
    const c = maskCanvasRef.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    pushUndoSnapshot();
    ctx.clearRect(0, 0, c.width, c.height);
    onMaskChange('');
  };

  const handleInvert = () => {
    const c = maskCanvasRef.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    pushUndoSnapshot();
    const imgData = ctx.getImageData(0, 0, c.width, c.height);
    for (let i = 0; i < imgData.data.length; i += 4) {
      if (imgData.data[i + 3] > 10) {
        imgData.data[i + 3] = 0;
      } else {
        imgData.data[i] = 243;
        imgData.data[i + 1] = 139;
        imgData.data[i + 2] = 168;
        imgData.data[i + 3] = 185;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    exportMask();
  };

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <button
          type="button"
          onClick={() => setTool('brush')}
          className={`px-2 py-0.5 rounded ${tool === 'brush' ? 'bg-pink/30 text-pink font-medium' : 'bg-surface0 text-subtext0'}`}
        >
          🖌 Brush
        </button>
        <button
          type="button"
          onClick={() => setTool('erase')}
          className={`px-2 py-0.5 rounded ${tool === 'erase' ? 'bg-blue/30 text-blue font-medium' : 'bg-surface0 text-subtext0'}`}
        >
          ⌫ Erase
        </button>
        <label className="flex items-center gap-1 text-subtext0">
          <span>Size</span>
          <input
            type="range"
            min={6}
            max={120}
            value={brushSize}
            onChange={(e) => setBrushSize(Number(e.target.value))}
            className="w-20 accent-pink"
          />
          <span className="w-6 text-right">{brushSize}</span>
        </label>
        <button type="button" onClick={handleUndo} className="px-1.5 py-0.5 rounded bg-surface0 text-subtext0 hover:text-text">
          ↶ Undo
        </button>
        <button type="button" onClick={handleInvert} className="px-1.5 py-0.5 rounded bg-surface0 text-subtext0 hover:text-text">
          ⇄ Invert
        </button>
        <button type="button" onClick={handleClear} className="px-1.5 py-0.5 rounded bg-surface0 text-red hover:bg-red/20">
          Clear
        </button>
      </div>

      <div className="relative rounded border border-surface1 bg-crust overflow-hidden flex items-center justify-center max-h-72">
        <div className="relative inline-block max-w-full max-h-72" style={{ aspectRatio: `${dims.w} / ${dims.h}` }}>
          <canvas ref={imgCanvasRef} className="block max-w-full max-h-72 w-auto h-auto" />
          <canvas
            ref={maskCanvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerLeave={handlePointerUp}
            className="absolute inset-0 w-full h-full cursor-crosshair touch-none"
          />
        </div>
      </div>
      <p className="text-[10px] text-subtext0 italic">
        Paint over the area you want ComfyUI to regenerate ({dims.w}×{dims.h}).
      </p>
    </div>
  );
};
