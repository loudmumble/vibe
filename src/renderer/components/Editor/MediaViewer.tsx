import React, { useEffect, useRef, useState } from 'react';
import type { MediaProbeData } from '../../types/electron';
import { formatMediaBytes, isVideoFilePath } from '../../utils/mediaFiles';
import { useMediaStore, type ImageStudioMode, type VideoStudioMode } from '../../stores/mediaStore';

interface MediaViewerProps {
  filePath: string;
  fileName: string;
  workspaceRoot: string;
  onOpenMediaStudio: () => void;
}

/**
 * Center-pane native Image & Video viewer when opening media files from the File Explorer,
 * with zoom, alpha checkerboard, frame-stepped video playback, FFprobe info, ComfyUI PNG
 * metadata inspection, and 1-click handoff into the dedicated Media Studio tab.
 */
export const MediaViewer: React.FC<MediaViewerProps> = ({
  filePath,
  fileName,
  workspaceRoot,
  onOpenMediaStudio,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [dataUrl, setDataUrl] = useState<string>('');
  const [sizeBytes, setSizeBytes] = useState<number>(0);
  const [metadata, setMetadata] = useState<{ prompt?: Record<string, unknown>; workflow?: Record<string, unknown> }>({});
  const [probe, setProbe] = useState<MediaProbeData | null>(null);
  const [zoom, setZoom] = useState<number>(100);
  const [checkerboard, setCheckerboard] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const isVideo = isVideoFilePath(filePath);
  const sendToImageStudio = useMediaStore((s) => s.sendToImageStudio);
  const sendToVideoStudio = useMediaStore((s) => s.sendToVideoStudio);
  const applyRemix = useMediaStore((s) => s.applyRemix);

  const activeSourceRef = useRef({ filePath, workspaceRoot, mounted: true });
  activeSourceRef.current.filePath = filePath;
  activeSourceRef.current.workspaceRoot = workspaceRoot;
  useEffect(() => {
    activeSourceRef.current.mounted = true;
    return () => {
      activeSourceRef.current.mounted = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setStatusMsg(null);
    setDataUrl('');
    setSizeBytes(0);
    setMetadata({});
    setProbe(null);

    Promise.all([
      window.electronAPI.mediaReadAsset(filePath, workspaceRoot).catch((err: unknown) => ({
        success: false as const,
        dataUrl: undefined,
        sizeBytes: undefined,
        metadata: undefined,
        error: err instanceof Error ? err.message : String(err),
      })),
      window.electronAPI.mediaProbe(filePath, workspaceRoot).catch(() => ({ success: false as const, info: undefined })),
    ]).then(([assetRes, probeRes]) => {
      if (!alive) return;
      if (assetRes.success && assetRes.dataUrl) {
        setDataUrl(assetRes.dataUrl);
        setSizeBytes(assetRes.sizeBytes ?? 0);
        setMetadata(assetRes.metadata ?? {});
      } else {
        setError(assetRes.error || 'Could not load media preview');
      }
      if (probeRes.success && probeRes.info) {
        setProbe(probeRes.info);
      }
      setLoading(false);
    });

    return () => {
      alive = false;
    };
  }, [filePath, workspaceRoot]);

  const handoffImage = (mode: ImageStudioMode) => {
    sendToImageStudio(filePath, mode);
    onOpenMediaStudio();
  };

  const handoffVideo = (mode: VideoStudioMode) => {
    sendToVideoStudio(filePath, mode);
    onOpenMediaStudio();
  };

  const handleExtractCurrentFrame = async () => {
    const reqFilePath = filePath;
    const reqWorkspaceRoot = workspaceRoot;
    const t = videoRef.current?.currentTime ?? 0;
    setStatusMsg('Extracting frame…');
    try {
      const res = await window.electronAPI.mediaExtractFrame({
        inputPath: reqFilePath,
        timestampSec: t,
        workspaceRoot: reqWorkspaceRoot,
      });
      const stillActive =
        activeSourceRef.current.mounted &&
        activeSourceRef.current.filePath === reqFilePath &&
        activeSourceRef.current.workspaceRoot === reqWorkspaceRoot;
      if (!stillActive) return;
      if (res.success && res.outputPath) {
        setStatusMsg(`Saved frame → ${res.relativePath ?? res.outputPath}`);
        sendToImageStudio(res.outputPath, 'inpaint');
        onOpenMediaStudio();
      } else {
        setStatusMsg(res.error || 'Frame extraction failed (is ffmpeg installed?)');
      }
    } catch (err) {
      const stillActive =
        activeSourceRef.current.mounted &&
        activeSourceRef.current.filePath === reqFilePath &&
        activeSourceRef.current.workspaceRoot === reqWorkspaceRoot;
      if (stillActive) {
        setStatusMsg(err instanceof Error ? err.message : 'Frame extraction failed');
      }
    }
  };

  const handleRemixMetadata = () => {
    if (!metadata.prompt) return;
    let pos = '';
    let neg = '';
    let seed = '';
    for (const node of Object.values(metadata.prompt)) {
      if (!node || typeof node !== 'object') continue;
      const n = node as { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } };
      if (n.class_type === 'CLIPTextEncode' && typeof n.inputs?.text === 'string') {
        const title = (n._meta?.title || '').toLowerCase();
        if (title.includes('neg')) neg = n.inputs.text;
        else if (!pos) pos = n.inputs.text;
      }
      if (n.class_type === 'KSampler' && typeof n.inputs?.seed === 'number') {
        seed = String(n.inputs.seed);
      }
    }
    if (pos) {
      applyRemix(pos, neg, seed);
      onOpenMediaStudio();
    }
  };

  const stepVideoFrame = (deltaFrames: number) => {
    const v = videoRef.current;
    if (!v) return;
    const fps = probe?.fps && probe.fps > 0 ? probe.fps : 24;
    v.pause();
    v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + deltaFrames / fps));
  };

  return (
    <div className="flex flex-col h-full bg-base text-text overflow-hidden">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-mantle border-b border-surface0 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span>{isVideo ? '🎬' : '🖼️'}</span>
          <span className="font-medium truncate">{fileName}</span>
          <span className="text-[11px] text-subtext0">
            {formatMediaBytes(sizeBytes)}
            {probe?.width && probe?.height ? ` · ${probe.width}×${probe.height}` : ''}
            {probe?.durationSec !== undefined ? ` · ${probe.durationSec.toFixed(2)}s` : ''}
            {probe?.fps ? ` · ${probe.fps}fps` : ''}
            {probe?.videoCodec ? ` · ${probe.videoCodec}` : ''}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!isVideo ? (
            <>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(25, z - 25))}
                className="px-1.5 py-0.5 rounded bg-surface0 text-subtext0 hover:text-text"
                title="Zoom Out"
              >
                −
              </button>
              <span className="text-[11px] w-10 text-center text-subtext0">{zoom}%</span>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(400, z + 25))}
                className="px-1.5 py-0.5 rounded bg-surface0 text-subtext0 hover:text-text"
                title="Zoom In"
              >
                +
              </button>
              <button
                type="button"
                onClick={() => setCheckerboard((c) => !c)}
                className={`px-1.5 py-0.5 rounded ${checkerboard ? 'bg-surface1 text-text' : 'bg-surface0 text-subtext0'}`}
                title="Toggle transparency grid"
              >
                ▦
              </button>
              <button
                type="button"
                onClick={() => handoffImage('inpaint')}
                className="px-2 py-0.5 rounded bg-pink/20 text-pink hover:bg-pink/30 font-medium"
              >
                🖌 Inpaint
              </button>
              <button
                type="button"
                onClick={() => handoffImage('img2img')}
                className="px-2 py-0.5 rounded bg-blue/20 text-blue hover:bg-blue/30"
              >
                Img2Img
              </button>
              <button
                type="button"
                onClick={() => handoffImage('upscale')}
                className="px-2 py-0.5 rounded bg-green/20 text-green hover:bg-green/30"
              >
                Upscale
              </button>
              <button
                type="button"
                onClick={() => handoffVideo('img2vid')}
                className="px-2 py-0.5 rounded bg-mauve/20 text-mauve hover:bg-mauve/30"
              >
                🎬 Animate
              </button>
              {metadata.prompt && (
                <button
                  type="button"
                  onClick={handleRemixMetadata}
                  className="px-2 py-0.5 rounded bg-yellow/20 text-yellow hover:bg-yellow/30"
                  title="Reuse embedded ComfyUI prompt and seed"
                >
                  ♻ Remix
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => stepVideoFrame(-1)}
                className="px-2 py-0.5 rounded bg-surface0 text-subtext0 hover:text-text"
              >
                ⏮ -1f
              </button>
              <button
                type="button"
                onClick={() => stepVideoFrame(1)}
                className="px-2 py-0.5 rounded bg-surface0 text-subtext0 hover:text-text"
              >
                +1f ⏭
              </button>
              <button
                type="button"
                onClick={() => void handleExtractCurrentFrame()}
                className="px-2 py-0.5 rounded bg-pink/20 text-pink hover:bg-pink/30"
              >
                📸 Frame → Inpaint
              </button>
              <button
                type="button"
                onClick={() => handoffVideo('edit')}
                className="px-2 py-0.5 rounded bg-blue/20 text-blue hover:bg-blue/30 font-medium"
              >
                ✂ Edit in Media Studio
              </button>
            </>
          )}
        </div>
      </div>

      {statusMsg && (
        <div className="px-3 py-1 bg-surface0/70 text-[11px] text-blue border-b border-surface1">{statusMsg}</div>
      )}

      {/* Main Viewport */}
      <div
        className="flex-1 overflow-auto flex items-center justify-center p-4"
        style={
          !isVideo && checkerboard
            ? {
                backgroundImage:
                  'linear-gradient(45deg, #24273a 25%, transparent 25%), linear-gradient(-45deg, #24273a 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #24273a 75%), linear-gradient(-45deg, transparent 75%, #24273a 75%)',
                backgroundSize: '16px 16px',
                backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
              }
            : undefined
        }
      >
        {loading ? (
          <div className="text-xs text-subtext0">Loading media preview…</div>
        ) : error ? (
          <div className="text-xs text-red max-w-md text-center space-y-2">
            <div>{error}</div>
            {isVideo && (
              <button
                type="button"
                onClick={() => handoffVideo('edit')}
                className="px-3 py-1 rounded bg-blue/20 text-blue hover:bg-blue/30"
              >
                Open in Video Studio (FFmpeg)
              </button>
            )}
          </div>
        ) : isVideo ? (
          <video
            ref={videoRef}
            src={dataUrl}
            controls
            className="max-w-full max-h-full rounded shadow-lg bg-crust"
          />
        ) : (
          <img
            src={dataUrl}
            alt={fileName}
            style={{ width: `${zoom}%`, maxWidth: zoom <= 100 ? '100%' : 'none' }}
            className="rounded shadow-lg object-contain transition-all"
          />
        )}
      </div>
    </div>
  );
};
