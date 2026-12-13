import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { MediaGalleryItemInfo, MediaProbeData, MediaWorkflowParam } from '../../types/electron';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import {
  useMediaStore,
  type ImageStudioMode,
  type MediaSubTab,
  type VideoStudioMode,
} from '../../stores/mediaStore';
import { formatMediaBytes } from '../../utils/mediaFiles';
import { MaskCanvas } from './MaskCanvas';

interface MediaPanelProps {
  currentPath?: string | null;
  onOpenAssetInEditor?: (filePath: string) => void;
}

const ASPECT_PRESETS = [
  { label: '1:1 (1024)', w: 1024, h: 1024 },
  { label: '16:9 (1344×768)', w: 1344, h: 768 },
  { label: '9:16 (768×1344)', w: 768, h: 1344 },
  { label: '4:3 (1152×896)', w: 1152, h: 896 },
  { label: 'Fast (512)', w: 512, h: 512 },
];

const MediaPanel: React.FC<MediaPanelProps> = ({ currentPath, onOpenAssetInEditor }) => {
  const orchestratorCwd = useOrchestratorStore((s) => s.cwd);
  const workspaceRoot = (currentPath || orchestratorCwd || '').trim();

  const {
    activeSubTab,
    imageMode,
    videoMode,
    selectedSourceImage,
    selectedSourceVideo,
    remixPrompt,
    remixNegativePrompt,
    remixSeed,
    config,
    colabNotebookUrl,
    health,
    ffmpeg,
    inventory,
    localProcess,
    gallery,
    galleryOutputDir,
    activeJob,
    loading,
    setActiveSubTab,
    setImageMode,
    setVideoMode,
    setSelectedSourceImage,
    setSelectedSourceVideo,
    setActiveJob,
    sendToImageStudio,
    sendToVideoStudio,
    applyRemix,
    refreshAll,
    refreshGallery,
  } = useMediaStore();

  // Setup / Colab drawer state
  const [setupOpen, setSetupOpen] = useState(false);
  const [cfgUrl, setCfgUrl] = useState('http://127.0.0.1:8188');
  const [cfgApiKey, setCfgApiKey] = useState('');
  const [cfgOutputDir, setCfgOutputDir] = useState('.vibe/media');
  const [cfgLocalDir, setCfgLocalDir] = useState('');
  const [cfgAutoFreeVram, setCfgAutoFreeVram] = useState(true);
  const [colabInput, setColabInput] = useState('');
  const [setupMsg, setSetupMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Image Studio state
  const [prompt, setPrompt] = useState('');
  const [negativePrompt, setNegativePrompt] = useState('blurry, low quality, distorted, watermark');
  const [checkpoint, setCheckpoint] = useState('');
  const [width, setWidth] = useState(1024);
  const [height, setHeight] = useState(1024);
  const [steps, setSteps] = useState(24);
  const [cfgScale, setCfgScale] = useState(5.5);
  const [denoise, setDenoise] = useState(0.7);
  const [sampler, setSampler] = useState('euler');
  const [scheduler, setScheduler] = useState('normal');
  const [seed, setSeed] = useState('');
  const [batchSize, setBatchSize] = useState(1);
  const [loraName, setLoraName] = useState('');
  const [loraStrength, setLoraStrength] = useState(0.8);
  const [controlNetName, setControlNetName] = useState('');
  const [controlNetImage, setControlNetImage] = useState('');
  const [controlNetStrength, setControlNetStrength] = useState(0.75);
  const [upscaleModel, setUpscaleModel] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [sourceImagePreviewUrl, setSourceImagePreviewUrl] = useState('');
  const [maskPngBase64, setMaskPngBase64] = useState('');

  // Quick FFmpeg Image Edit state
  const [imgEditW, setImgEditW] = useState('');
  const [imgEditH, setImgEditH] = useState('');
  const [imgEditRotate, setImgEditRotate] = useState<0 | 90 | 180 | 270>(0);
  const [imgEditFlipH, setImgEditFlipH] = useState(false);
  const [imgEditFlipV, setImgEditFlipV] = useState(false);
  const [imgEditFormat, setImgEditFormat] = useState<'png' | 'webp' | 'jpg'>('png');

  // Video Studio state
  const [vidPrompt, setVidPrompt] = useState('');
  const [vidNegPrompt, setVidNegPrompt] = useState('low quality, jitter, flicker, watermark');
  const [vidEngine, setVidEngine] = useState<'ltx' | 'wan' | 'animatediff'>('ltx');
  const [vidCheckpoint, setVidCheckpoint] = useState('');
  const [vidWidth, setVidWidth] = useState(768);
  const [vidHeight, setVidHeight] = useState(512);
  const [vidFrames, setVidFrames] = useState(49);
  const [vidFps, setVidFps] = useState(24);
  const [vidSteps, setVidSteps] = useState(25);

  // Video FFmpeg Editor state
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null);
  const [videoPreviewUrl, setVideoPreviewUrl] = useState('');
  const [videoProbe, setVideoProbe] = useState<MediaProbeData | null>(null);
  const [trimStart, setTrimStart] = useState('0');
  const [trimEnd, setTrimEnd] = useState('5');
  const [exportFormat, setExportFormat] = useState<'mp4' | 'webm' | 'gif'>('mp4');
  const [exportSpeed, setExportSpeed] = useState('1');
  const [exportFps, setExportFps] = useState('');
  const [exportWidth, setExportWidth] = useState('');
  const [muteAudio, setMuteAudio] = useState(false);
  const [concatSelected, setConcatSelected] = useState<string[]>([]);

  // Custom Workflows state
  const [customJson, setCustomJson] = useState('');
  const [workflowParams, setWorkflowParams] = useState<MediaWorkflowParam[]>([]);
  const [workflowOverrides, setWorkflowOverrides] = useState<Record<string, string | number | boolean>>({});

  // Gallery state
  const [galleryFilter, setGalleryFilter] = useState<'all' | 'image' | 'video'>('all');
  const [thumbCache, setThumbCache] = useState<Record<string, string>>({});
  const [compareMode, setCompareMode] = useState(false);
  const [compareLeft, setCompareLeft] = useState('');
  const [compareRight, setCompareRight] = useState('');
  const [compareSplit, setCompareSplit] = useState(50);

  // Action feedback
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);

  // Initial load + live progress subscription
  useEffect(() => {
    void refreshAll(workspaceRoot);
    const unsub = window.electronAPI.onMediaProgress((ev) => {
      setActiveJob(ev);
      if (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'cancelled') {
        if (workspaceRoot) void refreshGallery(workspaceRoot);
      }
    });
    return () => unsub();
  }, [workspaceRoot, refreshAll, refreshGallery, setActiveJob]);

  // Sync config into Setup inputs
  useEffect(() => {
    if (!config) return;
    setCfgUrl(config.baseUrl);
    setCfgOutputDir(config.outputDir);
    setCfgLocalDir(config.localComfyDir || '');
    setCfgAutoFreeVram(config.autoFreeVram);
  }, [config]);

  // Auto-select first detected checkpoint/upscaler/video engine
  useEffect(() => {
    if (!inventory) return;
    if (!checkpoint && inventory.checkpoints.length > 0) setCheckpoint(inventory.checkpoints[0]);
    if (!vidCheckpoint && inventory.checkpoints.length > 0) setVidCheckpoint(inventory.checkpoints[0]);
    if (!upscaleModel && inventory.upscalers.length > 0) setUpscaleModel(inventory.upscalers[0]);
    if (inventory.hasWanVideo && !inventory.hasLtxVideo) setVidEngine('wan');
    else if (inventory.hasLtxVideo) setVidEngine('ltx');
  }, [inventory, checkpoint, vidCheckpoint, upscaleModel]);

  // Sync Remix state from store
  useEffect(() => {
    if (remixPrompt) setPrompt(remixPrompt);
    if (remixNegativePrompt) setNegativePrompt(remixNegativePrompt);
    if (remixSeed) setSeed(remixSeed);
  }, [remixPrompt, remixNegativePrompt, remixSeed]);

  // Load source image preview for Img2Img / Inpaint / Upscale / Remove BG
  useEffect(() => {
    if (!selectedSourceImage || !workspaceRoot) {
      setSourceImagePreviewUrl('');
      return;
    }
    let alive = true;
    window.electronAPI.mediaReadAsset(selectedSourceImage, workspaceRoot).then((res) => {
      if (!alive) return;
      if (res.success && res.dataUrl && res.mediaType === 'image') {
        setSourceImagePreviewUrl(res.dataUrl);
      } else {
        setSourceImagePreviewUrl('');
      }
    });
    return () => { alive = false; };
  }, [selectedSourceImage, workspaceRoot]);

  // Load source video preview & probe info for FFmpeg editor
  useEffect(() => {
    if (!selectedSourceVideo || !workspaceRoot) {
      setVideoPreviewUrl('');
      setVideoProbe(null);
      return;
    }
    let alive = true;
    Promise.all([
      window.electronAPI.mediaReadAsset(selectedSourceVideo, workspaceRoot),
      window.electronAPI.mediaProbe(selectedSourceVideo, workspaceRoot),
    ]).then(([asset, probe]) => {
      if (!alive) return;
      if (asset.success && asset.dataUrl && asset.mediaType === 'video') {
        setVideoPreviewUrl(asset.dataUrl);
      } else {
        setVideoPreviewUrl('');
      }
      if (probe.success && probe.info) {
        setVideoProbe(probe.info);
        if (probe.info.durationSec) {
          setTrimStart('0');
          setTrimEnd(probe.info.durationSec.toFixed(2));
        }
      }
    });
    return () => { alive = false; };
  }, [selectedSourceVideo, workspaceRoot]);

  // Lazy-load image thumbnails when Gallery tab is active
  useEffect(() => {
    if (activeSubTab !== 'gallery' || !workspaceRoot) return;
    let alive = true;
    const toLoad = gallery
      .filter((item) => item.mediaType === 'image' && item.sizeBytes <= 8 * 1024 * 1024 && !thumbCache[item.filePath])
      .slice(0, 24);
    for (const item of toLoad) {
      window.electronAPI.mediaReadAsset(item.filePath, workspaceRoot).then((res) => {
        if (!alive) return;
        if (res.success && res.dataUrl) {
          setThumbCache((prev) => ({ ...prev, [item.filePath]: res.dataUrl! }));
        }
      });
    }
    return () => { alive = false; };
  }, [activeSubTab, gallery, workspaceRoot, thumbCache]);

  const galleryImages = useMemo(() => gallery.filter((g) => g.mediaType === 'image'), [gallery]);
  const galleryVideos = useMemo(() => gallery.filter((g) => g.mediaType === 'video'), [gallery]);
  const visibleGallery = useMemo(() => {
    if (galleryFilter === 'all') return gallery;
    return gallery.filter((g) => g.mediaType === galleryFilter);
  }, [gallery, galleryFilter]);

  const pickWorkspaceFile = async (extensions: string[], onPicked: (filePath: string) => void) => {
    const res = await window.electronAPI.openFileDialog({
      properties: ['openFile'],
      filters: [{ name: 'Media', extensions }],
    });
    if (!res.canceled && res.filePaths[0]) {
      onPicked(res.filePaths[0]);
    }
  };

  const handleSaveSetup = async () => {
    setSetupMsg(null);
    const res = await window.electronAPI.mediaSaveConfig({
      baseUrl: cfgUrl.trim(),
      ...(cfgApiKey.trim() ? { apiKey: cfgApiKey.trim(), authScheme: 'bearer' as const } : {}),
      outputDir: cfgOutputDir.trim() || '.vibe/media',
      localComfyDir: cfgLocalDir.trim(),
      autoFreeVram: cfgAutoFreeVram,
    });
    if (!res.success) {
      setSetupMsg({ ok: false, text: res.error || 'Failed to save ComfyUI settings' });
      return;
    }
    setCfgApiKey('');
    setSetupMsg({ ok: true, text: 'Saved ComfyUI configuration.' });
    await refreshAll(workspaceRoot);
  };

  const handleApplyColab = async () => {
    setSetupMsg(null);
    const res = await window.electronAPI.mediaApplyColabConnect(colabInput);
    if (!res.success) {
      setSetupMsg({ ok: false, text: res.error || 'Invalid Colab connect string' });
      return;
    }
    setColabInput('');
    setSetupMsg({
      ok: true,
      text: `Connected to Colab ComfyUI${res.preset ? ` (${res.preset})` : ''} — ${res.health?.online ? 'Online' : 'Saved (waiting for server)'}`,
    });
    await refreshAll(workspaceRoot);
  };

  const handleRunImage = async () => {
    if (!workspaceRoot) {
      setBanner({ ok: false, text: 'Open a workspace folder first so outputs can be saved safely.' });
      return;
    }
    setBanner(null);

    if (imageMode === 'basic') {
      if (!selectedSourceImage) {
        setBanner({ ok: false, text: 'Select a source image to edit.' });
        return;
      }
      setBusy(true);
      const res = await window.electronAPI.mediaEditImageBasic({
        inputPath: selectedSourceImage,
        workspaceRoot,
        options: {
          ...(imgEditW ? { width: Number(imgEditW) } : {}),
          ...(imgEditH ? { height: Number(imgEditH) } : {}),
          rotateDeg: imgEditRotate,
          flipH: imgEditFlipH,
          flipV: imgEditFlipV,
          format: imgEditFormat,
        },
      });
      setBusy(false);
      if (!res.success) {
        setBanner({ ok: false, text: res.error || 'Image edit failed' });
      } else {
        setBanner({ ok: true, text: `Saved edited image → ${res.relativePath}` });
        await refreshGallery(workspaceRoot);
      }
      return;
    }

    if (!health?.online) {
      setBanner({ ok: false, text: 'ComfyUI is offline. Start local ComfyUI or connect a Colab/remote server in Setup.' });
      setSetupOpen(true);
      return;
    }

    const kindMap: Record<Exclude<ImageStudioMode, 'basic'>, string> = {
      txt2img: 'image-txt2img',
      img2img: 'image-img2img',
      inpaint: 'image-inpaint',
      upscale: 'image-upscale',
      rembg: 'image-rembg',
    };

    if ((imageMode === 'txt2img' || imageMode === 'img2img' || imageMode === 'inpaint') && !checkpoint.trim()) {
      setBanner({ ok: false, text: 'Select or enter a ComfyUI checkpoint model.' });
      return;
    }
    if (imageMode !== 'txt2img' && !selectedSourceImage) {
      setBanner({ ok: false, text: 'Select a source image from your workspace or Gallery.' });
      return;
    }
    if (imageMode === 'inpaint' && !maskPngBase64) {
      setBanner({ ok: false, text: 'Paint an inpaint mask over the image canvas first.' });
      return;
    }
    if (imageMode === 'upscale' && !upscaleModel.trim()) {
      setBanner({ ok: false, text: 'Select an installed ComfyUI upscale model.' });
      return;
    }

    setBusy(true);
    const parsedSeed = seed.trim() !== '' && Number.isFinite(Number(seed)) ? Number(seed) : undefined;
    const res = await window.electronAPI.mediaRunBuiltin({
      kind: kindMap[imageMode],
      workspaceRoot,
      imageParams: {
        prompt,
        negativePrompt,
        checkpoint: checkpoint.trim(),
        width,
        height,
        steps,
        cfg: cfgScale,
        denoise,
        sampler,
        scheduler,
        seed: parsedSeed,
        batchSize,
        sourceImagePath: selectedSourceImage || undefined,
        maskPngBase64: imageMode === 'inpaint' ? maskPngBase64 : undefined,
        loraName: loraName || undefined,
        loraStrength,
        controlNetName: controlNetName || undefined,
        controlNetImagePath: controlNetImage || undefined,
        controlNetStrength,
        upscaleModel: upscaleModel || undefined,
        rembgNodeClass: inventory?.rembgNodeClass || undefined,
      },
    });
    setBusy(false);

    if (!res.success) {
      setBanner({ ok: false, text: res.cancelled ? 'Generation cancelled.' : (res.error || 'Generation failed') });
    } else {
      const first = res.outputs?.[0];
      setBanner({
        ok: true,
        text: `Generated ${res.outputs?.length ?? 0} asset(s)${first ? ` → ${first.relativePath}` : ''}`,
      });
      await refreshGallery(workspaceRoot);
      if (first && onOpenAssetInEditor) {
        onOpenAssetInEditor(first.filePath);
      }
    }
  };

  const handleRunVideo = async () => {
    if (!workspaceRoot) {
      setBanner({ ok: false, text: 'Open a workspace folder first.' });
      return;
    }
    setBanner(null);

    if (videoMode === 'edit') {
      if (!selectedSourceVideo) {
        setBanner({ ok: false, text: 'Select a source video first.' });
        return;
      }
      setBusy(true);
      const start = Number(trimStart);
      const end = Number(trimEnd);
      const res = await window.electronAPI.mediaTransformVideo({
        inputPath: selectedSourceVideo,
        workspaceRoot,
        options: {
          ...(Number.isFinite(start) && start >= 0 ? { startSec: start } : {}),
          ...(Number.isFinite(end) && end > (Number.isFinite(start) ? start : 0) ? { endSec: end } : {}),
          ...(exportWidth ? { width: Number(exportWidth) } : {}),
          ...(exportFps ? { fps: Number(exportFps) } : {}),
          ...(exportSpeed && Number(exportSpeed) !== 1 ? { speed: Number(exportSpeed) } : {}),
          muteAudio,
          format: exportFormat,
        },
      });
      setBusy(false);
      if (!res.success) {
        setBanner({ ok: false, text: res.error || 'Video export failed' });
      } else {
        setBanner({ ok: true, text: `Exported video → ${res.relativePath}` });
        await refreshGallery(workspaceRoot);
      }
      return;
    }

    if (!health?.online) {
      setBanner({ ok: false, text: 'ComfyUI is offline. Start local ComfyUI or connect a Colab GPU server.' });
      setSetupOpen(true);
      return;
    }
    if (!vidCheckpoint.trim()) {
      setBanner({ ok: false, text: 'Select or enter a ComfyUI video checkpoint.' });
      return;
    }
    if (videoMode === 'img2vid' && !selectedSourceImage) {
      setBanner({ ok: false, text: 'Select a start keyframe image for Image-to-Video.' });
      return;
    }

    setBusy(true);
    const res = await window.electronAPI.mediaRunBuiltin({
      kind: videoMode === 'img2vid' ? 'video-img2vid' : 'video-txt2vid',
      workspaceRoot,
      videoParams: {
        prompt: vidPrompt,
        negativePrompt: vidNegPrompt,
        checkpoint: vidCheckpoint.trim(),
        engine: vidEngine,
        width: vidWidth,
        height: vidHeight,
        frames: vidFrames,
        fps: vidFps,
        steps: vidSteps,
        sourceImagePath: videoMode === 'img2vid' ? selectedSourceImage : undefined,
        hasVhsVideoCombine: inventory?.hasVhsVideoCombine ?? false,
      },
    });
    setBusy(false);

    if (!res.success) {
      setBanner({ ok: false, text: res.cancelled ? 'Video render cancelled.' : (res.error || 'Video render failed') });
    } else {
      const first = res.outputs?.[0];
      setBanner({ ok: true, text: `Rendered video → ${first?.relativePath ?? 'saved'}` });
      await refreshGallery(workspaceRoot);
      if (first) setSelectedSourceVideo(first.filePath);
    }
  };

  const handleExtractFrameToInpaint = async () => {
    if (!selectedSourceVideo || !workspaceRoot) return;
    const t = videoPreviewRef.current?.currentTime ?? Number(trimStart) ?? 0;
    setBusy(true);
    const res = await window.electronAPI.mediaExtractFrame({
      inputPath: selectedSourceVideo,
      timestampSec: Number.isFinite(t) ? t : 0,
      workspaceRoot,
    });
    setBusy(false);
    if (!res.success || !res.outputPath) {
      setBanner({ ok: false, text: res.error || 'Frame extraction failed' });
      return;
    }
    await refreshGallery(workspaceRoot);
    sendToImageStudio(res.outputPath, 'inpaint');
    setBanner({ ok: true, text: `Extracted frame at ${t.toFixed(2)}s → ready to inpaint!` });
  };

  const handleConcatSelected = async () => {
    if (concatSelected.length < 2 || !workspaceRoot) {
      setBanner({ ok: false, text: 'Select at least 2 clips to stitch together.' });
      return;
    }
    setBusy(true);
    const res = await window.electronAPI.mediaConcatVideos({
      inputPaths: concatSelected,
      workspaceRoot,
    });
    setBusy(false);
    if (!res.success) {
      setBanner({ ok: false, text: res.error || 'Video stitch failed' });
    } else {
      setConcatSelected([]);
      setBanner({ ok: true, text: `Merged clips → ${res.relativePath}` });
      await refreshGallery(workspaceRoot);
    }
  };

  const handleInspectWorkflow = async () => {
    setBanner(null);
    const res = await window.electronAPI.mediaInspectWorkflow(customJson);
    if (!res.success) {
      setBanner({ ok: false, text: res.error || 'Invalid ComfyUI workflow JSON' });
      setWorkflowParams([]);
      return;
    }
    const params = res.params ?? [];
    setWorkflowParams(params);
    const initial: Record<string, string | number | boolean> = {};
    for (const p of params) {
      initial[`${p.nodeId}.${p.inputKey}`] = p.currentValue;
    }
    setWorkflowOverrides(initial);
    setBanner({ ok: true, text: `Loaded ${res.nodeCount} nodes · ${params.length} editable parameters.` });
  };

  const handleRunCustomWorkflow = async () => {
    if (!workspaceRoot) {
      setBanner({ ok: false, text: 'Open a workspace folder first.' });
      return;
    }
    setBusy(true);
    setBanner(null);
    const res = await window.electronAPI.mediaRunCustomWorkflow({
      rawJson: customJson,
      overrides: workflowOverrides,
      workspaceRoot,
    });
    setBusy(false);
    if (!res.success) {
      setBanner({ ok: false, text: res.error || 'Custom workflow failed' });
    } else {
      setBanner({ ok: true, text: `Custom workflow saved ${res.outputs?.length ?? 0} file(s).` });
      await refreshGallery(workspaceRoot);
    }
  };

  const handleGalleryRemix = async (item: MediaGalleryItemInfo) => {
    const res = await window.electronAPI.mediaReadAsset(item.filePath, workspaceRoot);
    if (!res.success || !res.metadata?.prompt) {
      setBanner({ ok: false, text: 'No embedded ComfyUI metadata found in this file.' });
      return;
    }
    let pos = '';
    let neg = '';
    let s = '';
    for (const node of Object.values(res.metadata.prompt)) {
      if (!node || typeof node !== 'object') continue;
      const n = node as { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } };
      if (n.class_type === 'CLIPTextEncode' && typeof n.inputs?.text === 'string') {
        const title = (n._meta?.title || '').toLowerCase();
        if (title.includes('neg')) neg = n.inputs.text;
        else if (!pos) pos = n.inputs.text;
      }
      if (n.class_type === 'KSampler' && typeof n.inputs?.seed === 'number') {
        s = String(n.inputs.seed);
      }
    }
    applyRemix(pos || item.promptPreview || '', neg, s);
    setBanner({ ok: true, text: `Loaded prompt & seed from ${item.filename}` });
  };

  const vramLabel =
    health?.vramTotalBytes
      ? `${((health.vramFreeBytes ?? 0) / 1024 ** 3).toFixed(1)}/${(health.vramTotalBytes / 1024 ** 3).toFixed(1)} GB VRAM`
      : null;

  return (
    <div className="flex flex-col h-full bg-base text-text text-xs overflow-hidden">
      {/* Header */}
      <div className="px-3 py-2 bg-mantle border-b border-surface0 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-semibold text-sm text-mauve">🎬 Media Studio</span>
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
              health?.online ? 'bg-green/20 text-green' : 'bg-red/20 text-red'
            }`}
            title={health?.error || health?.baseUrl || 'ComfyUI status'}
          >
            {health?.online ? `● ComfyUI${health.gpuName ? ` · ${health.gpuName.slice(0, 18)}` : ''}` : '○ ComfyUI Offline'}
          </span>
          {vramLabel && <span className="text-[10px] text-subtext0">{vramLabel}</span>}
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] ${
              ffmpeg?.ffmpeg ? 'bg-blue/15 text-blue' : 'bg-yellow/15 text-yellow'
            }`}
          >
            {ffmpeg?.ffmpeg ? 'FFmpeg ✓' : 'FFmpeg missing'}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {health?.online && (
            <button
              type="button"
              onClick={async () => {
                const res = await window.electronAPI.mediaFreeVram();
                setBanner({ ok: res.success, text: res.success ? 'Freed ComfyUI GPU VRAM.' : (res.error || 'Failed to free VRAM') });
                void refreshAll(workspaceRoot);
              }}
              className="px-2 py-0.5 rounded bg-surface0 hover:bg-surface1 text-[11px] text-yellow"
              title="Unload models from ComfyUI VRAM so Ollama / llama.cpp can use full GPU memory"
            >
              🧹 Free VRAM
            </button>
          )}
          <button
            type="button"
            onClick={() => void refreshAll(workspaceRoot)}
            disabled={loading}
            className="px-2 py-0.5 rounded bg-surface0 hover:bg-surface1 text-[11px] text-subtext1"
          >
            {loading ? '…' : '↻'}
          </button>
          <button
            type="button"
            onClick={() => setSetupOpen((o) => !o)}
            className={`px-2 py-0.5 rounded text-[11px] ${setupOpen ? 'bg-mauve/25 text-mauve' : 'bg-surface0 text-subtext1 hover:bg-surface1'}`}
          >
            ⚙ Setup
          </button>
        </div>
      </div>

      {/* Collapsible Connection / Colab / Local Launcher Drawer */}
      {setupOpen && (
        <div className="p-3 bg-mantle/80 border-b border-surface1 space-y-2.5 text-[11px]">
          <div className="grid grid-cols-2 gap-2">
            <label className="block col-span-2">
              <span className="text-subtext0">ComfyUI Server URL</span>
              <input
                value={cfgUrl}
                onChange={(e) => setCfgUrl(e.target.value)}
                placeholder="http://127.0.0.1:8188 or https://..."
                className="input text-xs w-full mt-0.5"
              />
            </label>
            <label className="block">
              <span className="text-subtext0">API Key {config?.hasApiKey ? '(Configured)' : '(Optional)'}</span>
              <input
                type="password"
                value={cfgApiKey}
                onChange={(e) => setCfgApiKey(e.target.value)}
                placeholder={config?.hasApiKey ? 'Enter new key to replace' : 'Bearer token for remote/Colab'}
                autoComplete="off"
                className="input text-xs w-full mt-0.5"
              />
            </label>
            <label className="block">
              <span className="text-subtext0">Workspace Output Folder</span>
              <input
                value={cfgOutputDir}
                onChange={(e) => setCfgOutputDir(e.target.value)}
                placeholder=".vibe/media"
                className="input text-xs w-full mt-0.5"
              />
            </label>
            <label className="block col-span-2">
              <span className="text-subtext0">Local ComfyUI Directory (Optional — folder with main.py)</span>
              <div className="flex gap-1.5 mt-0.5">
                <input
                  value={cfgLocalDir}
                  onChange={(e) => setCfgLocalDir(e.target.value)}
                  placeholder="/home/user/ComfyUI"
                  className="input text-xs flex-1"
                />
                {localProcess?.running ? (
                  <button
                    type="button"
                    onClick={async () => {
                      await window.electronAPI.mediaStopLocal();
                      await refreshAll(workspaceRoot);
                    }}
                    className="px-2 py-1 rounded bg-red/20 text-red hover:bg-red/30"
                  >
                    Stop Local
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={async () => {
                      const r = await window.electronAPI.mediaStartLocal(cfgLocalDir || undefined);
                      setSetupMsg({ ok: r.success, text: r.success ? 'Started local ComfyUI process.' : (r.error || 'Start failed') });
                      setTimeout(() => void refreshAll(workspaceRoot), 2500);
                    }}
                    className="px-2 py-1 rounded bg-green/20 text-green hover:bg-green/30"
                  >
                    Start Local
                  </button>
                )}
              </div>
            </label>
          </div>

          <div className="flex items-center justify-between">
            <label className="flex items-center gap-1.5 text-subtext1">
              <input
                type="checkbox"
                checked={cfgAutoFreeVram}
                onChange={(e) => setCfgAutoFreeVram(e.target.checked)}
                className="accent-mauve"
              />
              Auto-free ComfyUI VRAM after local renders (shares GPU cleanly with Ollama / llama.cpp)
            </label>
            <button
              type="button"
              onClick={() => void handleSaveSetup()}
              className="px-3 py-1 rounded bg-mauve/25 text-mauve hover:bg-mauve/35 font-medium"
            >
              Save
            </button>
          </div>

          {/* Google Colab ComfyUI GPU Launcher */}
          <div className="p-2 rounded border border-surface1 bg-base/70 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-text">☁ Google Colab ComfyUI GPU (L4 / A100 / H100)</span>
              <button
                type="button"
                onClick={() => void window.electronAPI.openExternal(colabNotebookUrl)}
                className="px-2 py-0.5 rounded bg-blue/20 text-blue hover:bg-blue/30 font-medium"
              >
                Open Colab Notebook ↗
              </button>
            </div>
            <div className="flex gap-1.5">
              <input
                type="password"
                value={colabInput}
                onChange={(e) => setColabInput(e.target.value)}
                placeholder="vibe-colab://connect?url=https://...&key=..."
                autoComplete="off"
                className="input text-xs flex-1"
              />
              <button
                type="button"
                disabled={!colabInput.trim()}
                onClick={() => void handleApplyColab()}
                className="px-2.5 py-1 rounded bg-green/20 text-green hover:bg-green/30 disabled:opacity-40 font-medium"
              >
                Connect
              </button>
            </div>
          </div>

          {setupMsg && (
            <div className={setupMsg.ok ? 'text-green' : 'text-red'}>{setupMsg.text}</div>
          )}
        </div>
      )}

      {/* Live Generation Progress & Preview */}
      {activeJob && (activeJob.status === 'queued' || activeJob.status === 'running' || activeJob.status === 'downloading') && (
        <div className="px-3 py-2 bg-surface0/70 border-b border-surface1 flex items-center gap-3">
          {activeJob.previewDataUrl && (
            <img
              src={activeJob.previewDataUrl}
              alt="Live latent preview"
              className="w-12 h-12 rounded object-cover border border-surface2 shrink-0"
            />
          )}
          <div className="flex-1 min-w-0 space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="truncate font-medium text-mauve">
                {activeJob.message || (activeJob.step !== undefined ? `Step ${activeJob.step}/${activeJob.maxSteps}` : 'Rendering…')}
              </span>
              {activeJob.percent !== undefined && <span className="text-subtext0">{activeJob.percent}%</span>}
            </div>
            <div className="h-1.5 rounded bg-crust overflow-hidden">
              <div
                className="h-full bg-mauve transition-all"
                style={{ width: `${Math.max(4, activeJob.percent ?? 10)}%` }}
              />
            </div>
          </div>
          <button
            type="button"
            onClick={() => void window.electronAPI.mediaCancelJob(activeJob.jobId)}
            className="px-2 py-1 rounded bg-red/20 text-red hover:bg-red/30 text-[11px] font-medium shrink-0"
          >
            ■ Stop
          </button>
        </div>
      )}

      {banner && (
        <div
          className={`px-3 py-1.5 text-[11px] border-b border-surface1 flex items-center justify-between ${
            banner.ok ? 'bg-green/10 text-green' : 'bg-red/10 text-red'
          }`}
        >
          <span className="truncate">{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="ml-2 opacity-70 hover:opacity-100">
            ×
          </button>
        </div>
      )}

      {/* Sub-Tabs */}
      <div className="flex border-b border-surface0 bg-mantle/50 px-2 pt-1 gap-1">
        {(
          [
            { id: 'image', label: '🖼️ Image' },
            { id: 'video', label: '🎬 Video' },
            { id: 'workflows', label: '🧩 Workflows' },
            { id: 'gallery', label: `🗂️ Gallery (${gallery.length})` },
          ] as { id: MediaSubTab; label: string }[]
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setActiveSubTab(t.id)}
            className={`px-2.5 py-1.5 text-xs rounded-t transition-colors ${
              activeSubTab === t.id
                ? 'bg-base text-mauve font-semibold border-t border-x border-surface1'
                : 'text-subtext0 hover:text-text'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Sub-Tab Body */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {/* ═══ IMAGE STUDIO ═══ */}
        {activeSubTab === 'image' && (
          <>
            <div className="flex flex-wrap gap-1">
              {(
                [
                  { id: 'txt2img', label: 'Text → Image' },
                  { id: 'img2img', label: 'Img → Img' },
                  { id: 'inpaint', label: '🖌 Inpaint' },
                  { id: 'upscale', label: '⬆ Upscale' },
                  { id: 'rembg', label: '✂ Remove BG' },
                  { id: 'basic', label: '📐 Quick Edit' },
                ] as { id: ImageStudioMode; label: string }[]
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setImageMode(m.id)}
                  className={`px-2 py-1 rounded text-[11px] ${
                    imageMode === m.id ? 'bg-mauve/25 text-mauve font-medium' : 'bg-surface0 text-subtext0 hover:text-text'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {imageMode !== 'txt2img' && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-subtext0 text-[11px]">Source Image</span>
                  <button
                    type="button"
                    onClick={() => void pickWorkspaceFile(['png', 'jpg', 'jpeg', 'webp', 'bmp'], setSelectedSourceImage)}
                    className="text-[11px] text-blue hover:underline"
                  >
                    Browse File…
                  </button>
                </div>
                <select
                  value={selectedSourceImage}
                  onChange={(e) => setSelectedSourceImage(e.target.value)}
                  className="input text-xs w-full"
                >
                  <option value="">Select from Gallery or Browse…</option>
                  {selectedSourceImage && !galleryImages.some((g) => g.filePath === selectedSourceImage) && (
                    <option value={selectedSourceImage}>{selectedSourceImage}</option>
                  )}
                  {galleryImages.map((g) => (
                    <option key={g.filePath} value={g.filePath}>
                      {g.filename} ({formatMediaBytes(g.sizeBytes)})
                    </option>
                  ))}
                </select>

                {imageMode === 'inpaint' && sourceImagePreviewUrl && (
                  <MaskCanvas imageDataUrl={sourceImagePreviewUrl} onMaskChange={setMaskPngBase64} />
                )}
                {imageMode !== 'inpaint' && sourceImagePreviewUrl && (
                  <img
                    src={sourceImagePreviewUrl}
                    alt="Source preview"
                    className="max-h-40 rounded border border-surface1 object-contain bg-crust"
                  />
                )}
              </div>
            )}

            {imageMode === 'basic' ? (
              <div className="space-y-2 p-2.5 rounded border border-surface1 bg-mantle/50">
                <div className="text-[11px] text-subtext0">Deterministic FFmpeg edit (instant, zero GPU VRAM):</div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Width (px)</span>
                    <input value={imgEditW} onChange={(e) => setImgEditW(e.target.value)} placeholder="auto" className="input text-xs w-full mt-0.5" />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Height (px)</span>
                    <input value={imgEditH} onChange={(e) => setImgEditH(e.target.value)} placeholder="auto" className="input text-xs w-full mt-0.5" />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Rotate</span>
                    <select
                      value={imgEditRotate}
                      onChange={(e) => setImgEditRotate(Number(e.target.value) as 0 | 90 | 180 | 270)}
                      className="input text-xs w-full mt-0.5"
                    >
                      <option value={0}>0°</option>
                      <option value={90}>90° CW</option>
                      <option value={180}>180°</option>
                      <option value={270}>270° CW</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Output Format</span>
                    <select
                      value={imgEditFormat}
                      onChange={(e) => setImgEditFormat(e.target.value as 'png' | 'webp' | 'jpg')}
                      className="input text-xs w-full mt-0.5"
                    >
                      <option value="png">PNG (Lossless)</option>
                      <option value="webp">WebP</option>
                      <option value="jpg">JPEG</option>
                    </select>
                  </label>
                </div>
                <div className="flex gap-3 text-[11px]">
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={imgEditFlipH} onChange={(e) => setImgEditFlipH(e.target.checked)} className="accent-mauve" />
                    Flip Horizontal
                  </label>
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={imgEditFlipV} onChange={(e) => setImgEditFlipV(e.target.checked)} className="accent-mauve" />
                    Flip Vertical
                  </label>
                </div>
              </div>
            ) : imageMode === 'upscale' ? (
              <label className="block">
                <span className="text-[11px] text-subtext0">Upscale Model</span>
                <select
                  value={upscaleModel}
                  onChange={(e) => setUpscaleModel(e.target.value)}
                  className="input text-xs w-full mt-0.5"
                >
                  <option value="">Select Upscaler…</option>
                  {(inventory?.upscalers ?? []).map((u) => (
                    <option key={u} value={u}>{u}</option>
                  ))}
                </select>
              </label>
            ) : imageMode === 'rembg' ? (
              <div className="p-2 rounded bg-surface0/60 text-[11px] text-subtext1">
                {inventory?.rembgNodeClass
                  ? `Detected ComfyUI background removal node: ${inventory.rembgNodeClass}`
                  : 'No RMBG / BiRefNet node detected on ComfyUI (install ComfyUI_essentials or ComfyUI-RMBG to use Remove BG).'}
              </div>
            ) : (
              <>
                <label className="block">
                  <span className="text-[11px] text-subtext0">Prompt</span>
                  <textarea
                    rows={3}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="Describe the image to generate or edit…"
                    className="input text-xs w-full mt-0.5"
                  />
                </label>

                <label className="block">
                  <span className="text-[11px] text-subtext0">Negative Prompt</span>
                  <input
                    value={negativePrompt}
                    onChange={(e) => setNegativePrompt(e.target.value)}
                    className="input text-xs w-full mt-0.5"
                  />
                </label>

                <label className="block">
                  <span className="text-[11px] text-subtext0">Checkpoint Model</span>
                  {inventory && inventory.checkpoints.length > 0 ? (
                    <select value={checkpoint} onChange={(e) => setCheckpoint(e.target.value)} className="input text-xs w-full mt-0.5">
                      {inventory.checkpoints.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      value={checkpoint}
                      onChange={(e) => setCheckpoint(e.target.value)}
                      placeholder="e.g. flux1-dev-fp8.safetensors or sd_xl_base_1.0.safetensors"
                      className="input text-xs w-full mt-0.5"
                    />
                  )}
                </label>

                {imageMode === 'txt2img' && (
                  <div className="space-y-1">
                    <div className="flex flex-wrap gap-1">
                      {ASPECT_PRESETS.map((p) => (
                        <button
                          key={p.label}
                          type="button"
                          onClick={() => { setWidth(p.w); setHeight(p.h); }}
                          className={`px-1.5 py-0.5 rounded text-[10px] ${
                            width === p.w && height === p.h ? 'bg-blue/25 text-blue' : 'bg-surface0 text-subtext0'
                          }`}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="block">
                        <span className="text-[11px] text-subtext0">Width</span>
                        <input type="number" value={width} onChange={(e) => setWidth(Number(e.target.value))} className="input text-xs w-full mt-0.5" />
                      </label>
                      <label className="block">
                        <span className="text-[11px] text-subtext0">Height</span>
                        <input type="number" value={height} onChange={(e) => setHeight(Number(e.target.value))} className="input text-xs w-full mt-0.5" />
                      </label>
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="text-[11px] text-subtext0 hover:text-text"
                >
                  {showAdvanced ? '▾ Hide' : '▸ Show'} Advanced (Steps, CFG, Seed, LoRA, ControlNet)
                </button>

                {showAdvanced && (
                  <div className="grid grid-cols-2 gap-2 p-2 rounded border border-surface1 bg-mantle/50">
                    <label className="block">
                      <span className="text-[11px] text-subtext0">Steps</span>
                      <input type="number" value={steps} onChange={(e) => setSteps(Number(e.target.value))} className="input text-xs w-full mt-0.5" />
                    </label>
                    <label className="block">
                      <span className="text-[11px] text-subtext0">CFG Scale</span>
                      <input type="number" step="0.5" value={cfgScale} onChange={(e) => setCfgScale(Number(e.target.value))} className="input text-xs w-full mt-0.5" />
                    </label>
                    {(imageMode === 'img2img' || imageMode === 'inpaint') && (
                      <label className="block">
                        <span className="text-[11px] text-subtext0">Denoise ({denoise.toFixed(2)})</span>
                        <input type="range" min={0.1} max={1} step={0.05} value={denoise} onChange={(e) => setDenoise(Number(e.target.value))} className="w-full accent-mauve" />
                      </label>
                    )}
                    <label className="block">
                      <span className="text-[11px] text-subtext0">Seed (blank = random)</span>
                      <input value={seed} onChange={(e) => setSeed(e.target.value)} placeholder="Random" className="input text-xs w-full mt-0.5" />
                    </label>
                    <label className="block">
                      <span className="text-[11px] text-subtext0">Sampler</span>
                      <select value={sampler} onChange={(e) => setSampler(e.target.value)} className="input text-xs w-full mt-0.5">
                        {(inventory?.samplers.length ? inventory.samplers : ['euler', 'euler_ancestral', 'dpmpp_2m', 'uni_pc']).map((s) => (
                          <option key={s} value={s}>{s}</option>
                        ))}
                      </select>
                    </label>
                    <label className="block">
                      <span className="text-[11px] text-subtext0">Scheduler</span>
                      <select value={scheduler} onChange={(e) => setScheduler(e.target.value)} className="input text-xs w-full mt-0.5">
                        {(inventory?.schedulers.length ? inventory.schedulers : ['normal', 'karras', 'simple', 'sgm_uniform']).map((s) => (
                          <option key={s} value={s}>{s}</option>
                        ))}
                      </select>
                    </label>
                    <label className="block">
                      <span className="text-[11px] text-subtext0">Batch Size</span>
                      <input type="number" min={1} max={8} value={batchSize} onChange={(e) => setBatchSize(Number(e.target.value))} className="input text-xs w-full mt-0.5" />
                    </label>
                    <label className="block">
                      <span className="text-[11px] text-subtext0">LoRA (Optional)</span>
                      <select value={loraName} onChange={(e) => setLoraName(e.target.value)} className="input text-xs w-full mt-0.5">
                        <option value="">None</option>
                        {(inventory?.loras ?? []).map((l) => (
                          <option key={l} value={l}>{l}</option>
                        ))}
                      </select>
                    </label>
                    {loraName && (
                      <label className="block">
                        <span className="text-[11px] text-subtext0">LoRA Strength ({loraStrength.toFixed(2)})</span>
                        <input type="range" min={0} max={2} step={0.05} value={loraStrength} onChange={(e) => setLoraStrength(Number(e.target.value))} className="w-full accent-mauve" />
                      </label>
                    )}
                    <label className="block col-span-2">
                      <span className="text-[11px] text-subtext0">ControlNet (Optional)</span>
                      <div className="flex gap-1.5 mt-0.5">
                        <select value={controlNetName} onChange={(e) => setControlNetName(e.target.value)} className="input text-xs flex-1">
                          <option value="">None</option>
                          {(inventory?.controlnets ?? []).map((cn) => (
                            <option key={cn} value={cn}>{cn}</option>
                          ))}
                        </select>
                        {controlNetName && (
                          <button
                            type="button"
                            onClick={() => void pickWorkspaceFile(['png', 'jpg', 'jpeg', 'webp'], setControlNetImage)}
                            className="px-2 py-0.5 rounded bg-surface0 text-blue"
                          >
                            {controlNetImage ? 'Guide ✓' : 'Pick Guide'}
                          </button>
                        )}
                      </div>
                    </label>
                    {controlNetName && (
                      <label className="block col-span-2">
                        <span className="text-[11px] text-subtext0">ControlNet Strength ({controlNetStrength.toFixed(2)})</span>
                        <input type="range" min={0} max={2} step={0.05} value={controlNetStrength} onChange={(e) => setControlNetStrength(Number(e.target.value))} className="w-full accent-mauve" />
                      </label>
                    )}
                  </div>
                )}
              </>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRunImage()}
              className="w-full py-2 rounded bg-mauve text-crust font-semibold hover:opacity-90 disabled:opacity-45"
            >
              {busy
                ? 'Working…'
                : imageMode === 'basic'
                  ? 'Apply Quick Edit (FFmpeg)'
                  : imageMode === 'inpaint'
                    ? '🖌 Run ComfyUI Inpaint'
                    : imageMode === 'upscale'
                      ? '⬆ Upscale with ComfyUI'
                      : imageMode === 'rembg'
                        ? '✂ Remove Background'
                        : '✨ Generate Image'}
            </button>
          </>
        )}

        {/* ═══ VIDEO STUDIO ═══ */}
        {activeSubTab === 'video' && (
          <>
            <div className="flex gap-1">
              {(
                [
                  { id: 'txt2vid', label: 'Text → Video' },
                  { id: 'img2vid', label: 'Image → Video' },
                  { id: 'edit', label: '✂ Video Editor (FFmpeg)' },
                ] as { id: VideoStudioMode; label: string }[]
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setVideoMode(m.id)}
                  className={`px-2 py-1 rounded text-[11px] ${
                    videoMode === m.id ? 'bg-mauve/25 text-mauve font-medium' : 'bg-surface0 text-subtext0 hover:text-text'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {videoMode === 'edit' ? (
              <div className="space-y-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-subtext0">Source Video</span>
                    <button
                      type="button"
                      onClick={() => void pickWorkspaceFile(['mp4', 'webm', 'mov', 'mkv'], setSelectedSourceVideo)}
                      className="text-[11px] text-blue hover:underline"
                    >
                      Browse Video…
                    </button>
                  </div>
                  <select
                    value={selectedSourceVideo}
                    onChange={(e) => setSelectedSourceVideo(e.target.value)}
                    className="input text-xs w-full"
                  >
                    <option value="">Select from Gallery or Browse…</option>
                    {selectedSourceVideo && !galleryVideos.some((g) => g.filePath === selectedSourceVideo) && (
                      <option value={selectedSourceVideo}>{selectedSourceVideo}</option>
                    )}
                    {galleryVideos.map((g) => (
                      <option key={g.filePath} value={g.filePath}>
                        {g.filename} ({formatMediaBytes(g.sizeBytes)})
                      </option>
                    ))}
                  </select>
                </div>

                {videoPreviewUrl && (
                  <div className="space-y-1.5">
                    <video ref={videoPreviewRef} src={videoPreviewUrl} controls className="w-full max-h-48 rounded bg-crust" />
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-subtext0">
                        {videoProbe?.width && videoProbe?.height ? `${videoProbe.width}×${videoProbe.height}` : ''}
                        {videoProbe?.durationSec !== undefined ? ` · ${videoProbe.durationSec.toFixed(2)}s` : ''}
                        {videoProbe?.fps ? ` · ${videoProbe.fps}fps` : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleExtractFrameToInpaint()}
                        className="px-2 py-0.5 rounded bg-pink/20 text-pink hover:bg-pink/30"
                      >
                        📸 Extract Current Frame → Inpaint
                      </button>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2 p-2.5 rounded border border-surface1 bg-mantle/50">
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Trim Start (sec)</span>
                    <input value={trimStart} onChange={(e) => setTrimStart(e.target.value)} className="input text-xs w-full mt-0.5" />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Trim End (sec)</span>
                    <input value={trimEnd} onChange={(e) => setTrimEnd(e.target.value)} className="input text-xs w-full mt-0.5" />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Format</span>
                    <select value={exportFormat} onChange={(e) => setExportFormat(e.target.value as 'mp4' | 'webm' | 'gif')} className="input text-xs w-full mt-0.5">
                      <option value="mp4">MP4 (H.264)</option>
                      <option value="webm">WebM (VP9)</option>
                      <option value="gif">Animated GIF</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Speed (0.25–4x)</span>
                    <input value={exportSpeed} onChange={(e) => setExportSpeed(e.target.value)} className="input text-xs w-full mt-0.5" />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Target Width (px)</span>
                    <input value={exportWidth} onChange={(e) => setExportWidth(e.target.value)} placeholder="keep" className="input text-xs w-full mt-0.5" />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Target FPS</span>
                    <input value={exportFps} onChange={(e) => setExportFps(e.target.value)} placeholder="keep" className="input text-xs w-full mt-0.5" />
                  </label>
                  <label className="flex items-center gap-1.5 col-span-2 text-[11px]">
                    <input type="checkbox" checked={muteAudio} onChange={(e) => setMuteAudio(e.target.checked)} className="accent-mauve" />
                    Strip Audio Track
                  </label>
                </div>

                <button
                  type="button"
                  disabled={busy || !selectedSourceVideo}
                  onClick={() => void handleRunVideo()}
                  className="w-full py-2 rounded bg-blue text-crust font-semibold hover:opacity-90 disabled:opacity-45"
                >
                  {busy ? 'Encoding…' : `✂ Trim & Export ${exportFormat.toUpperCase()}`}
                </button>

                {/* Clip Stitcher */}
                {galleryVideos.length >= 2 && (
                  <div className="p-2.5 rounded border border-surface1 bg-mantle/40 space-y-2">
                    <div className="font-medium text-[11px] text-subtext1">🎞️ Stitch Multiple Clips (Concat)</div>
                    <div className="space-y-1 max-h-32 overflow-y-auto">
                      {galleryVideos.map((v) => {
                        const checked = concatSelected.includes(v.filePath);
                        return (
                          <label key={v.filePath} className="flex items-center gap-1.5 text-[11px]">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) setConcatSelected((s) => [...s, v.filePath]);
                                else setConcatSelected((s) => s.filter((x) => x !== v.filePath));
                              }}
                              className="accent-mauve"
                            />
                            <span className="truncate">{v.filename}</span>
                          </label>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      disabled={busy || concatSelected.length < 2}
                      onClick={() => void handleConcatSelected()}
                      className="px-3 py-1 rounded bg-green/20 text-green hover:bg-green/30 disabled:opacity-40 text-[11px] font-medium"
                    >
                      Merge {concatSelected.length} Clips → MP4
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2.5">
                {videoMode === 'img2vid' && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] text-subtext0">Start Keyframe Image</span>
                      <button
                        type="button"
                        onClick={() => void pickWorkspaceFile(['png', 'jpg', 'jpeg', 'webp'], setSelectedSourceImage)}
                        className="text-[11px] text-blue hover:underline"
                      >
                        Browse…
                      </button>
                    </div>
                    <select
                      value={selectedSourceImage}
                      onChange={(e) => setSelectedSourceImage(e.target.value)}
                      className="input text-xs w-full"
                    >
                      <option value="">Select Start Frame…</option>
                      {galleryImages.map((g) => (
                        <option key={g.filePath} value={g.filePath}>{g.filename}</option>
                      ))}
                    </select>
                  </div>
                )}

                <label className="block">
                  <span className="text-[11px] text-subtext0">Video Prompt</span>
                  <textarea
                    rows={3}
                    value={vidPrompt}
                    onChange={(e) => setVidPrompt(e.target.value)}
                    placeholder="Describe motion, camera movement, and scene…"
                    className="input text-xs w-full mt-0.5"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Video Engine</span>
                    <select
                      value={vidEngine}
                      onChange={(e) => setVidEngine(e.target.value as 'ltx' | 'wan' | 'animatediff')}
                      className="input text-xs w-full mt-0.5"
                    >
                      <option value="ltx">LTX-Video {inventory?.hasLtxVideo ? '✓' : ''}</option>
                      <option value="wan">Wan 2.1 / 2.2 {inventory?.hasWanVideo ? '✓' : ''}</option>
                      <option value="animatediff">AnimateDiff / Batched</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Checkpoint</span>
                    {inventory && inventory.checkpoints.length > 0 ? (
                      <select value={vidCheckpoint} onChange={(e) => setVidCheckpoint(e.target.value)} className="input text-xs w-full mt-0.5">
                        {inventory.checkpoints.map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        value={vidCheckpoint}
                        onChange={(e) => setVidCheckpoint(e.target.value)}
                        placeholder="e.g. ltx-video-2b-v0.9.5.safetensors"
                        className="input text-xs w-full mt-0.5"
                      />
                    )}
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Width × Height</span>
                    <div className="flex gap-1 mt-0.5">
                      <input type="number" value={vidWidth} onChange={(e) => setVidWidth(Number(e.target.value))} className="input text-xs w-1/2" />
                      <input type="number" value={vidHeight} onChange={(e) => setVidHeight(Number(e.target.value))} className="input text-xs w-1/2" />
                    </div>
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-subtext0">Frames / FPS / Steps</span>
                    <div className="flex gap-1 mt-0.5">
                      <input type="number" value={vidFrames} onChange={(e) => setVidFrames(Number(e.target.value))} title="Frames" className="input text-xs w-1/3" />
                      <input type="number" value={vidFps} onChange={(e) => setVidFps(Number(e.target.value))} title="FPS" className="input text-xs w-1/3" />
                      <input type="number" value={vidSteps} onChange={(e) => setVidSteps(Number(e.target.value))} title="Steps" className="input text-xs w-1/3" />
                    </div>
                  </label>
                </div>

                <label className="block">
                  <span className="text-[11px] text-subtext0">Negative Prompt</span>
                  <input value={vidNegPrompt} onChange={(e) => setVidNegPrompt(e.target.value)} className="input text-xs w-full mt-0.5" />
                </label>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRunVideo()}
                  className="w-full py-2 rounded bg-mauve text-crust font-semibold hover:opacity-90 disabled:opacity-45"
                >
                  {busy ? 'Rendering Video…' : '🎬 Generate Video'}
                </button>
              </div>
            )}
          </>
        )}

        {/* ═══ CUSTOM WORKFLOWS ═══ */}
        {activeSubTab === 'workflows' && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-subtext0">
                Paste any ComfyUI <code>workflow_api.json</code> to auto-generate controls:
              </span>
              {config?.baseUrl && (
                <button
                  type="button"
                  onClick={() => void window.electronAPI.openExternal(config.baseUrl)}
                  className="px-2 py-0.5 rounded bg-blue/20 text-blue hover:bg-blue/30 text-[11px] shrink-0"
                >
                  Open ComfyUI Graph ↗
                </button>
              )}
            </div>

            <textarea
              rows={6}
              value={customJson}
              onChange={(e) => setCustomJson(e.target.value)}
              placeholder='{"1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "..."}}}'
              className="input text-[11px] font-mono w-full"
            />

            <div className="flex gap-2">
              <button
                type="button"
                onClick={async () => {
                  await pickWorkspaceFile(['json'], async (p) => {
                    const r = await window.electronAPI.readFile(p);
                    if (r.success && r.content) setCustomJson(r.content);
                  });
                }}
                className="px-2.5 py-1 rounded bg-surface0 text-subtext1 hover:bg-surface1 text-[11px]"
              >
                📂 Load JSON File
              </button>
              <button
                type="button"
                disabled={!customJson.trim()}
                onClick={() => void handleInspectWorkflow()}
                className="px-2.5 py-1 rounded bg-blue/20 text-blue hover:bg-blue/30 disabled:opacity-40 text-[11px] font-medium"
              >
                🔍 Inspect Parameters
              </button>
            </div>

            {workflowParams.length > 0 && (
              <div className="space-y-2 p-2.5 rounded border border-surface1 bg-mantle/50">
                <div className="text-[11px] font-medium text-mauve">Discovered Editable Inputs ({workflowParams.length})</div>
                {workflowParams.map((p) => {
                  const key = `${p.nodeId}.${p.inputKey}`;
                  const val = workflowOverrides[key] ?? p.currentValue;
                  return (
                    <label key={key} className="block">
                      <span className="text-[10px] text-subtext0">
                        [{p.nodeId}] {p.nodeTitle} · <code className="text-blue">{p.inputKey}</code>
                      </span>
                      {p.valueType === 'boolean' ? (
                        <input
                          type="checkbox"
                          checked={Boolean(val)}
                          onChange={(e) => setWorkflowOverrides((prev) => ({ ...prev, [key]: e.target.checked }))}
                          className="ml-2 accent-mauve"
                        />
                      ) : p.multiline ? (
                        <textarea
                          rows={2}
                          value={String(val)}
                          onChange={(e) => setWorkflowOverrides((prev) => ({ ...prev, [key]: e.target.value }))}
                          className="input text-xs w-full mt-0.5"
                        />
                      ) : (
                        <input
                          type={p.valueType === 'number' ? 'number' : 'text'}
                          value={String(val)}
                          onChange={(e) =>
                            setWorkflowOverrides((prev) => ({
                              ...prev,
                              [key]: p.valueType === 'number' ? Number(e.target.value) : e.target.value,
                            }))
                          }
                          className="input text-xs w-full mt-0.5"
                        />
                      )}
                    </label>
                  );
                })}
              </div>
            )}

            <button
              type="button"
              disabled={busy || !customJson.trim()}
              onClick={() => void handleRunCustomWorkflow()}
              className="w-full py-2 rounded bg-mauve text-crust font-semibold hover:opacity-90 disabled:opacity-45"
            >
              {busy ? 'Running Workflow…' : '▶ Run Custom ComfyUI Workflow'}
            </button>
          </div>
        )}

        {/* ═══ GALLERY & BEFORE/AFTER COMPARE ═══ */}
        {activeSubTab === 'gallery' && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                {(['all', 'image', 'video'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setGalleryFilter(f)}
                    className={`px-2 py-0.5 rounded text-[11px] capitalize ${
                      galleryFilter === f ? 'bg-mauve/25 text-mauve font-medium' : 'bg-surface0 text-subtext0'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                {galleryImages.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCompareMode((v) => !v);
                      if (!compareLeft && galleryImages[0]) setCompareLeft(galleryImages[0].filePath);
                      if (!compareRight && galleryImages[1]) setCompareRight(galleryImages[1].filePath);
                    }}
                    className={`px-2 py-0.5 rounded text-[11px] ${
                      compareMode ? 'bg-blue/25 text-blue font-medium' : 'bg-surface0 text-subtext0'
                    }`}
                  >
                    ⇄ Compare
                  </button>
                )}
                <span className="text-[10px] text-subtext0 font-mono">{galleryOutputDir}</span>
              </div>
            </div>

            {/* Before / After Slider */}
            {compareMode && galleryImages.length >= 2 && (
              <div className="p-2 rounded border border-surface1 bg-mantle/60 space-y-2">
                <div className="grid grid-cols-2 gap-1.5">
                  <select value={compareLeft} onChange={(e) => setCompareLeft(e.target.value)} className="input text-[11px]">
                    {galleryImages.map((g) => (
                      <option key={g.filePath} value={g.filePath}>Before: {g.filename}</option>
                    ))}
                  </select>
                  <select value={compareRight} onChange={(e) => setCompareRight(e.target.value)} className="input text-[11px]">
                    {galleryImages.map((g) => (
                      <option key={g.filePath} value={g.filePath}>After: {g.filename}</option>
                    ))}
                  </select>
                </div>
                {thumbCache[compareLeft] && thumbCache[compareRight] && (
                  <div className="relative w-full h-48 overflow-hidden rounded bg-crust select-none">
                    <img src={thumbCache[compareRight]} alt="After" className="absolute inset-0 w-full h-full object-contain" />
                    <div
                      className="absolute inset-0 overflow-hidden"
                      style={{ clipPath: `inset(0 ${100 - compareSplit}% 0 0)` }}
                    >
                      <img src={thumbCache[compareLeft]} alt="Before" className="w-full h-full object-contain" />
                    </div>
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-mauve pointer-events-none"
                      style={{ left: `${compareSplit}%` }}
                    />
                  </div>
                )}
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={compareSplit}
                  onChange={(e) => setCompareSplit(Number(e.target.value))}
                  className="w-full accent-mauve"
                />
              </div>
            )}

            {visibleGallery.length === 0 ? (
              <div className="text-center py-8 text-subtext0 text-xs">
                No media files in <code className="text-blue">{galleryOutputDir}</code> yet. Generate an image or video to populate the gallery.
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {visibleGallery.map((item) => (
                  <div key={item.filePath} className="rounded border border-surface1 bg-mantle/60 overflow-hidden flex flex-col">
                    <button
                      type="button"
                      onClick={() => onOpenAssetInEditor?.(item.filePath)}
                      className="relative h-28 bg-crust flex items-center justify-center overflow-hidden group"
                      title={`Open ${item.filename} in Media Viewer`}
                    >
                      {item.mediaType === 'image' && thumbCache[item.filePath] ? (
                        <img src={thumbCache[item.filePath]} alt={item.filename} className="w-full h-full object-cover group-hover:scale-105 transition-transform" />
                      ) : (
                        <span className="text-2xl">{item.mediaType === 'video' ? '🎬' : '🖼️'}</span>
                      )}
                      {item.hasComfyMetadata && (
                        <span className="absolute top-1 right-1 px-1 py-0.2 rounded bg-crust/80 text-[9px] text-yellow">
                          ComfyUI
                        </span>
                      )}
                    </button>
                    <div className="p-1.5 space-y-1">
                      <div className="text-[11px] font-medium truncate" title={item.filename}>{item.filename}</div>
                      {item.promptPreview && (
                        <div className="text-[10px] text-subtext0 truncate" title={item.promptPreview}>{item.promptPreview}</div>
                      )}
                      <div className="flex flex-wrap gap-1 text-[10px]">
                        {item.mediaType === 'image' ? (
                          <>
                            <button
                              type="button"
                              onClick={() => sendToImageStudio(item.filePath, 'inpaint')}
                              className="px-1.5 py-0.5 rounded bg-pink/15 text-pink hover:bg-pink/25"
                            >
                              Inpaint
                            </button>
                            <button
                              type="button"
                              onClick={() => sendToVideoStudio(item.filePath, 'img2vid')}
                              className="px-1.5 py-0.5 rounded bg-mauve/15 text-mauve hover:bg-mauve/25"
                            >
                              Animate
                            </button>
                            {item.hasComfyMetadata && (
                              <button
                                type="button"
                                onClick={() => void handleGalleryRemix(item)}
                                className="px-1.5 py-0.5 rounded bg-yellow/15 text-yellow hover:bg-yellow/25"
                              >
                                Remix
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => sendToVideoStudio(item.filePath, 'edit')}
                            className="px-1.5 py-0.5 rounded bg-blue/15 text-blue hover:bg-blue/25"
                          >
                            ✂ Edit
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={async () => {
                            await window.electronAPI.mediaDeleteAsset(item.filePath, workspaceRoot);
                            await refreshGallery(workspaceRoot);
                          }}
                          className="px-1.5 py-0.5 rounded bg-red/15 text-red hover:bg-red/25 ml-auto"
                          title="Delete asset"
                        >
                          🗑
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default MediaPanel;
