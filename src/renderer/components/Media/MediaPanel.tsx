import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { MediaGalleryItemInfo, MediaProbeData, MediaWorkflowParam } from '../../types/electron';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import {
  formatLocalComfyExitReason,
  getLatestComfyLogLine,
  useMediaStore,
  type ImageStudioMode,
  type MediaSubTab,
  type VideoStudioMode,
} from '../../stores/mediaStore';
import { formatMediaBytes } from '../../utils/mediaFiles';
import { useEditorStore } from '../../stores/editorStore';
import { MaskCanvas } from './MaskCanvas';
import { WorkflowGraphCanvas } from './WorkflowGraphCanvas';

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

type ImageArch = 'checkpoint' | 'qwen-image' | 'qwen-image-edit' | 'flux' | 'sd35';

const IMAGE_ARCH_PRESETS: Record<
  ImageArch,
  {
    label: string;
    shortLabel: string;
    steps: number;
    cfg: number;
    sampler: string;
    scheduler: string;
    negativePrompt: string;
    guidance?: number;
    shift?: number;
    dualClip?: boolean;
  }
> = {
  checkpoint: {
    label: 'Classic Checkpoint (SDXL / SD1.5)',
    shortLabel: 'Checkpoint',
    steps: 24,
    cfg: 5.5,
    sampler: 'euler',
    scheduler: 'normal',
    negativePrompt: 'blurry, low quality, distorted, watermark',
  },
  'qwen-image': {
    label: 'Qwen-Image (Split UNET + Qwen2.5-VL + VAE)',
    shortLabel: 'Qwen-Image',
    steps: 20,
    cfg: 4.0,
    sampler: 'euler',
    scheduler: 'simple',
    shift: 3.1,
    negativePrompt: '',
  },
  'qwen-image-edit': {
    label: 'Qwen-Image-Edit (Instruction Edit)',
    shortLabel: 'Qwen-Edit',
    steps: 20,
    cfg: 4.0,
    sampler: 'euler',
    scheduler: 'simple',
    shift: 3.1,
    negativePrompt: '',
  },
  flux: {
    label: 'Flux.1 (Split UNET + Dual CLIP + ae VAE)',
    shortLabel: 'Flux.1',
    steps: 20,
    cfg: 1.0,
    sampler: 'euler',
    scheduler: 'simple',
    guidance: 3.5,
    dualClip: true,
    negativePrompt: '',
  },
  sd35: {
    label: 'SD 3.5 (Split UNET + Dual CLIP + AuraFlow)',
    shortLabel: 'SD 3.5',
    steps: 28,
    cfg: 4.5,
    sampler: 'dpmpp_2m',
    scheduler: 'sgm_uniform',
    shift: 3.0,
    dualClip: true,
    negativePrompt: 'blurry, low quality, distorted',
  },
};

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
    remixNonce,
    customWorkflowJson,
    customWorkflowOverrides,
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
    setVisualGraphMode,
    customWorkflowRevision,
    setCustomWorkflowDraft,
    setCustomWorkflowOverridesForRevision,
    setCustomWorkflowOverride,
    setActiveJob,
    setLocalProcess,
    sendToImageStudio,
    sendToVideoStudio,
    applyRemix,
    refreshAll,
    pollHealth,
    refreshGallery,
  } = useMediaStore();

  // Setup / Colab drawer state
  const [setupOpen, setSetupOpen] = useState(false);
  const [cfgUrl, setCfgUrl] = useState('http://127.0.0.1:8188');
  const [cfgApiKey, setCfgApiKey] = useState('');
  const [cfgOutputDir, setCfgOutputDir] = useState('.vibe/media');
  const [cfgLocalDir, setCfgLocalDir] = useState('');
  const [cfgAutoFreeVram, setCfgAutoFreeVram] = useState(true);
  const [cfgUnloadOllama, setCfgUnloadOllama] = useState(false);
  const [cfgAutoStartLocal, setCfgAutoStartLocal] = useState(true);
  const [colabInput, setColabInput] = useState('');
  const [setupMsg, setSetupMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [startingLocal, setStartingLocal] = useState(false);
  const [showLocalLogs, setShowLocalLogs] = useState(false);
  const [startupElapsedSec, setStartupElapsedSec] = useState(0);
  const startupStartedAtRef = useRef<number | null>(null);

  // Image Studio state
  const [prompt, setPrompt] = useState('');
  const [negativePrompt, setNegativePrompt] = useState('blurry, low quality, distorted, watermark');
  const [enhancingPrompt, setEnhancingPrompt] = useState(false);
  const [imageArchitecture, setImageArchitecture] = useState<ImageArch>('checkpoint');
  const [checkpoint, setCheckpoint] = useState('');
  const [unetName, setUnetName] = useState('');
  const [clipName, setClipName] = useState('');
  const [clipName2, setClipName2] = useState('');
  const [vaeName, setVaeName] = useState('');
  const [fluxGuidance, setFluxGuidance] = useState(3.5);
  const [auraFlowShift, setAuraFlowShift] = useState(3.1);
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
  const [sourceImagePreview, setSourceImagePreview] = useState<{
    dataUrl: string;
    filePath: string;
    workspaceRoot: string;
  } | null>(null);
  const [maskBinding, setMaskBinding] = useState<{
    dataUrl: string;
    filePath: string;
    workspaceRoot: string;
  } | null>(null);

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
  const userSelectedVidEngineRef = useRef(false);
  const [vidCheckpoint, setVidCheckpoint] = useState('');
  const [vidWidth, setVidWidth] = useState(768);
  const [vidHeight, setVidHeight] = useState(512);
  const [vidFrames, setVidFrames] = useState(49);
  const [vidFps, setVidFps] = useState(24);
  const [vidSteps, setVidSteps] = useState(25);

  // Video FFmpeg Editor state (scoped to the currently selected clip + workspace)
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null);
  const [videoClipState, setVideoClipState] = useState<{
    filePath: string;
    workspaceRoot: string;
    previewUrl: string;
    probe: MediaProbeData | null;
    loaded: boolean;
  } | null>(null);
  const [trimStart, setTrimStart] = useState('0');
  const [trimEnd, setTrimEnd] = useState('');
  const [exportFormat, setExportFormat] = useState<'mp4' | 'webm' | 'gif'>('mp4');
  const [exportSpeed, setExportSpeed] = useState('1');
  const [exportFps, setExportFps] = useState('');
  const [exportWidth, setExportWidth] = useState('');
  const [muteAudio, setMuteAudio] = useState(false);
  const [concatSelected, setConcatSelected] = useState<string[]>([]);

  // Custom Workflows state (controls & overrides bound strictly to current shared draft revision)
  const customJson = customWorkflowJson;
  const workflowOverrides = customWorkflowOverrides;
  const [workflowParams, setWorkflowParams] = useState<MediaWorkflowParam[]>([]);
  const [inspectedRevision, setInspectedRevision] = useState<number | null>(null);
  const inspectSeqRef = useRef(0);

  // Drop stale sidebar parameter metadata if another consumer (e.g. center canvas) replaced the draft
  useEffect(() => {
    if (inspectedRevision !== null && inspectedRevision !== customWorkflowRevision) {
      setWorkflowParams([]);
      setInspectedRevision(null);
    }
  }, [customWorkflowRevision, inspectedRevision]);

  // Gallery state (workspace-isolated, bounded LRU cache + deduped in-flight reads)
  const [galleryFilter, setGalleryFilter] = useState<'all' | 'image' | 'video'>('all');
  const [thumbCache, setThumbCache] = useState<Record<string, string>>({});
  const thumbCacheRef = useRef<Record<string, string>>({});
  const thumbInFlightRef = useRef<Set<string>>(new Set());
  const thumbBytesRef = useRef<Record<string, number>>({});
  const [compareMode, setCompareMode] = useState(false);
  const [compareLeft, setCompareLeft] = useState('');
  const [compareRight, setCompareRight] = useState('');
  const [compareSplit, setCompareSplit] = useState(50);
  const [comparePairCache, setComparePairCache] = useState<
    Record<string, { dataUrl?: string; loading?: boolean; error?: string }>
  >({});
  const comparePairInFlightRef = useRef<Set<string>>(new Set());

  // Action feedback
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const lastAppliedRemixNonceRef = useRef(0);

  const thumbKey = (root: string, filePath: string) => `${root}\0${filePath}`;

  const runBusyOp = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    setBusy(true);
    try {
      return await fn();
    } catch (err) {
      setBanner({ ok: false, text: err instanceof Error ? err.message : String(err) });
      return null;
    } finally {
      setBusy(false);
    }
  };

  const updateCustomJson = (nextJson: string) => {
    inspectSeqRef.current += 1;
    setInspectedRevision(null);
    setCustomWorkflowDraft(nextJson, {});
    setWorkflowParams([]);
  };

  const openComfyGraphTab = (mode: 'live' | 'canvas') => {
    setVisualGraphMode(mode);
    useEditorStore.getState().openVirtualTab('comfyui');
  };

  const handleLoadBuiltinPreset = async (kind: string) => {
    setBanner(null);
    const res = await window.electronAPI.mediaBuildBuiltinGraph({
      kind,
      imageParams: {
        prompt: prompt || undefined,
        negativePrompt: negativePrompt || undefined,
        checkpoint: checkpoint || inventory?.checkpoints?.[0] || undefined,
        width,
        height,
        steps,
        cfg: cfgScale,
        denoise,
        sampler,
        scheduler,
        upscaleModel: upscaleModel || inventory?.upscalers?.[0] || undefined,
        rembgNodeClass: inventory?.rembgNodeClass || undefined,
      },
      videoParams: {
        prompt: vidPrompt || undefined,
        negativePrompt: vidNegPrompt || undefined,
        checkpoint: vidCheckpoint || inventory?.checkpoints?.[0] || undefined,
        engine: vidEngine,
        width: vidWidth,
        height: vidHeight,
        frames: vidFrames,
        fps: vidFps,
        steps: vidSteps,
        hasVhsVideoCombine: inventory?.hasVhsVideoCombine ?? false,
      },
    });
    if (!res.success || !res.json) {
      setBanner({ ok: false, text: res.error || 'Failed to build workflow preset' });
      return;
    }
    const params = res.params ?? [];
    const initial: Record<string, string | number | boolean> = {};
    for (const p of params) {
      initial[`${p.nodeId}.${p.inputKey}`] = p.currentValue;
    }
    inspectSeqRef.current += 1;
    const rev = setCustomWorkflowDraft(res.json, initial);
    setInspectedRevision(rev);
    setWorkflowParams(params);
    setBanner({
      ok: true,
      text: `Loaded "${kind}" graph (${res.nodeCount ?? 0} nodes · ${params.length} editable inputs).`,
    });
  };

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

  const startRequestInFlightRef = useRef(false);

  const isLocalBooting =
    !health?.online &&
    (startingLocal || Boolean(localProcess?.running) || Boolean(localProcess?.starting));

  // Continuously poll health while local ComfyUI is booting until it comes online or exits
  useEffect(() => {
    if (!isLocalBooting) {
      if (health?.online && startingLocal) {
        setStartingLocal(false);
      }
      startupStartedAtRef.current = null;
      return;
    }

    if (startupStartedAtRef.current === null) {
      startupStartedAtRef.current = localProcess?.startedAt ?? Date.now();
    }
    setStartupElapsedSec(Math.max(0, Math.floor((Date.now() - startupStartedAtRef.current) / 1000)));

    let cancelled = false;
    let inFlight = false;

    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        if (startupStartedAtRef.current !== null) {
          setStartupElapsedSec(Math.max(0, Math.floor((Date.now() - startupStartedAtRef.current) / 1000)));
        }
        const res = await pollHealth();
        if (cancelled) return;
        if (res.online) {
          startupStartedAtRef.current = null;
          setStartingLocal(false);
          setBanner({
            ok: true,
            text: `Local ComfyUI is online${res.health?.gpuName ? ` (${res.health.gpuName})` : ''} — ready to generate.`,
          });
          setSetupMsg(null);
        } else if (!startRequestInFlightRef.current && !res.localProcess?.running && !res.localProcess?.starting) {
          startupStartedAtRef.current = null;
          setStartingLocal(false);
          const reason = formatLocalComfyExitReason(res.localProcess);
          setBanner({ ok: false, text: reason });
          setSetupMsg({ ok: false, text: reason });
          setShowLocalLogs(true);
        }
      } finally {
        inFlight = false;
      }
    };

    const elapsedTimer = window.setInterval(() => {
      if (startupStartedAtRef.current !== null) {
        setStartupElapsedSec(Math.max(0, Math.floor((Date.now() - startupStartedAtRef.current) / 1000)));
      }
    }, 1000);
    const pollTimer = window.setInterval(() => {
      void tick();
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(elapsedTimer);
      window.clearInterval(pollTimer);
    };
  }, [isLocalBooting, health?.online, startingLocal, localProcess?.startedAt, pollHealth]);

  const handleStartLocal = async (customDir?: string, fromSetup = false) => {
    if (startingLocal) return;
    setStartingLocal(true);
    startRequestInFlightRef.current = true;
    startupStartedAtRef.current = Date.now();
    setStartupElapsedSec(0);
    const initialMsg = { ok: true, text: 'Starting local ComfyUI… (loading PyTorch & custom nodes)' };
    setBanner(initialMsg);
    if (fromSetup) setSetupMsg(initialMsg);
    try {
      const r = await window.electronAPI.mediaStartLocal(customDir);
      startRequestInFlightRef.current = false;
      if (!r.success) {
        setStartingLocal(false);
        startupStartedAtRef.current = null;
        const errMsg = { ok: false, text: r.error || 'Failed to start local ComfyUI' };
        setBanner(errMsg);
        if (fromSetup) setSetupMsg(errMsg);
        void pollHealth();
        return;
      }
      if (r.status) {
        setLocalProcess(r.status);
      }
      // Run an immediate health check in case ComfyUI is already listening or exited quickly
      const res = await pollHealth();
      if (res.online) {
        setStartingLocal(false);
        startupStartedAtRef.current = null;
        setBanner({
          ok: true,
          text: `Local ComfyUI is online${res.health?.gpuName ? ` (${res.health.gpuName})` : ''} — ready to generate.`,
        });
        if (fromSetup) setSetupMsg(null);
      } else if (!res.localProcess?.running && !res.localProcess?.starting) {
        setStartingLocal(false);
        startupStartedAtRef.current = null;
        const reason = formatLocalComfyExitReason(res.localProcess);
        setBanner({ ok: false, text: reason });
        if (fromSetup) setSetupMsg({ ok: false, text: reason });
        setShowLocalLogs(true);
      }
    } catch (err) {
      startRequestInFlightRef.current = false;
      setStartingLocal(false);
      startupStartedAtRef.current = null;
      const errMsg = { ok: false, text: err instanceof Error ? err.message : 'Failed to start local ComfyUI' };
      setBanner(errMsg);
      if (fromSetup) setSetupMsg(errMsg);
    }
  };

  const handleStopLocal = async () => {
    startRequestInFlightRef.current = false;
    setStartingLocal(false);
    startupStartedAtRef.current = null;
    const r = await window.electronAPI.mediaStopLocal();
    if (r.status) {
      setLocalProcess(r.status);
    }
    setBanner({ ok: true, text: 'Stopped local ComfyUI.' });
    await pollHealth();
  };

  // Sync config into Setup inputs
  useEffect(() => {
    if (!config) return;
    setCfgUrl(config.baseUrl);
    setCfgOutputDir(config.outputDir);
    setCfgLocalDir(config.localComfyDir || '');
    setCfgAutoFreeVram(config.autoFreeVram);
    setCfgUnloadOllama(Boolean(config.unloadOllamaOnLocalRun));
    setCfgAutoStartLocal(config.autoStartLocal !== false);
  }, [config]);

  const allAvailableUnets = useMemo(
    () => Array.from(new Set([...(inventory?.unets ?? []), ...(inventory?.ggufUnets ?? [])])),
    [inventory],
  );
  const allAvailableClips = useMemo(
    () => Array.from(new Set([...(inventory?.clips ?? []), ...(inventory?.ggufClips ?? [])])),
    [inventory],
  );
  const allAvailableVaes = useMemo(() => inventory?.vaes ?? [], [inventory]);

  const pickBestModel = (list: string[], patterns: RegExp[], exclude?: string): string => {
    for (const pat of patterns) {
      const hit = list.find((n) => pat.test(n) && n !== exclude);
      if (hit) return hit;
    }
    return list.find((n) => n !== exclude) ?? '';
  };

  // Reconcile model & video-engine selections against the active ComfyUI inventory
  useEffect(() => {
    if (!inventory) {
      setCheckpoint('');
      setVidCheckpoint('');
      setUpscaleModel('');
      return;
    }
    setCheckpoint((prev) =>
      prev && inventory.checkpoints.includes(prev) ? prev : (inventory.checkpoints[0] ?? ''),
    );
    setVidCheckpoint((prev) =>
      prev && inventory.checkpoints.includes(prev) ? prev : (inventory.checkpoints[0] ?? ''),
    );
    setUpscaleModel((prev) =>
      prev && inventory.upscalers.includes(prev) ? prev : (inventory.upscalers[0] ?? ''),
    );
    setVidEngine((prev) => {
      const supported =
        prev === 'ltx'
          ? inventory.hasLtxVideo
          : prev === 'wan'
            ? inventory.hasWanVideo
            : true;
      if (userSelectedVidEngineRef.current && supported) {
        return prev;
      }
      if (inventory.hasLtxVideo) return 'ltx';
      if (inventory.hasWanVideo) return 'wan';
      return 'animatediff';
    });
  }, [inventory]);

  // Auto-select matching UNET / CLIP / VAE when switching to a split-loader architecture
  useEffect(() => {
    if (imageArchitecture === 'checkpoint') return;
    if (imageArchitecture === 'qwen-image' || imageArchitecture === 'qwen-image-edit') {
      const pats = imageArchitecture === 'qwen-image-edit'
        ? [/qwen[-_ ]?image[-_ ]?edit/i, /qwen[-_ ]?image/i, /qwen/i]
        : [/qwen[-_ ]?image(?!.*edit)/i, /qwen[-_ ]?image/i, /qwen/i];
      setUnetName((prev) => (prev && allAvailableUnets.includes(prev) ? prev : pickBestModel(allAvailableUnets, pats)));
      setClipName((prev) => (prev && allAvailableClips.includes(prev) ? prev : pickBestModel(allAvailableClips, [/qwen.*vl/i, /qwen/i])));
      setClipName2('');
      setVaeName((prev) => (prev && allAvailableVaes.includes(prev) ? prev : pickBestModel(allAvailableVaes, [/qwen/i, /ae\.safetensors/i])));
    } else if (imageArchitecture === 'flux') {
      setUnetName((prev) => (prev && allAvailableUnets.includes(prev) ? prev : pickBestModel(allAvailableUnets, [/flux/i])));
      const nextC1 = clipName && allAvailableClips.includes(clipName)
        ? clipName
        : pickBestModel(allAvailableClips, [/t5xxl/i, /t5/i]);
      setClipName(nextC1);
      setClipName2((prev) =>
        prev && allAvailableClips.includes(prev) && prev !== nextC1
          ? prev
          : pickBestModel(allAvailableClips, [/clip[-_ ]?l/i], nextC1),
      );
      setVaeName((prev) => (prev && allAvailableVaes.includes(prev) ? prev : pickBestModel(allAvailableVaes, [/\bae\b/i, /flux/i])));
    } else if (imageArchitecture === 'sd35') {
      setUnetName((prev) => (prev && allAvailableUnets.includes(prev) ? prev : pickBestModel(allAvailableUnets, [/sd3/i])));
      const nextC1 = clipName && allAvailableClips.includes(clipName)
        ? clipName
        : pickBestModel(allAvailableClips, [/t5xxl/i, /clip[-_ ]?g/i, /t5/i]);
      setClipName(nextC1);
      setClipName2((prev) =>
        prev && allAvailableClips.includes(prev) && prev !== nextC1
          ? prev
          : pickBestModel(allAvailableClips, [/clip[-_ ]?l/i], nextC1),
      );
      setVaeName((prev) => (prev && allAvailableVaes.includes(prev) ? prev : pickBestModel(allAvailableVaes, [/sd3/i, /\bae\b/i])));
    }
  }, [imageArchitecture, allAvailableUnets, allAvailableClips, allAvailableVaes]);

  const handleSelectArchitecture = (arch: ImageArch) => {
    setImageArchitecture(arch);
    const preset = IMAGE_ARCH_PRESETS[arch];
    setSteps(preset.steps);
    setCfgScale(preset.cfg);
    setSampler(preset.sampler);
    setScheduler(preset.scheduler);
    setNegativePrompt(preset.negativePrompt);
    if (preset.guidance !== undefined) setFluxGuidance(preset.guidance);
    if (preset.shift !== undefined) setAuraFlowShift(preset.shift);
    if (arch === 'qwen-image-edit' && imageMode === 'txt2img') {
      setImageMode('img2img');
    }
  };

  const handleEnhancePrompt = async () => {
    const raw = prompt.trim();
    if (!raw || enhancingPrompt) return;
    setEnhancingPrompt(true);
    setBanner(null);
    try {
      const styleGuidance =
        imageArchitecture === 'checkpoint'
          ? 'Format as a rich visual prompt suitable for SDXL/SD1.5 with clear subject, composition, lighting, materials, camera angle, and style details.'
          : `Format as natural, vivid, richly descriptive English prose tailored for ${IMAGE_ARCH_PRESETS[imageArchitecture].shortLabel} (no keyword spam, no markdown, no quotes, single paragraph under 120 words).`;
      const chatId = `media-enhance-${Date.now()}`;
      const res = await window.electronAPI.orchestratorChatOnce(
        chatId,
        `Expand this image generation idea into a detailed prompt:\n\n${raw}`,
        'explore',
        {
          maxIterations: 1,
          systemPromptOverride:
            'You are an expert visual prompt engineer for local diffusion models. ' +
            styleGuidance +
            ' Return ONLY the improved prompt text with zero preamble or explanation.',
        },
      );
      if (res?.success && typeof res.text === 'string' && res.text.trim()) {
        const cleaned = res.text.trim().replace(/^["'`]+|["'`]+$/g, '');
        setPrompt(cleaned);
        setBanner({ ok: true, text: 'Enhanced prompt using active LLM.' });
      } else {
        setBanner({ ok: false, text: res?.error || 'Could not enhance prompt (verify an active LLM provider is online).' });
      }
    } catch (err) {
      setBanner({ ok: false, text: err instanceof Error ? err.message : 'Prompt enhancement failed' });
    } finally {
      setEnhancingPrompt(false);
    }
  };

  // Sync Remix state from store via monotonic remixNonce so repeated clicks & empty strings always apply
  useEffect(() => {
    if (remixNonce === 0 || remixNonce === lastAppliedRemixNonceRef.current) return;
    lastAppliedRemixNonceRef.current = remixNonce;
    setPrompt(remixPrompt);
    setNegativePrompt(remixNegativePrompt);
    setSeed(remixSeed);
  }, [remixNonce, remixPrompt, remixNegativePrompt, remixSeed]);

  // Load source image preview for Img2Img / Inpaint / Upscale / Remove BG
  // Immediately clear preview & mask when source or workspace changes so image A's mask cannot submit for image B
  useEffect(() => {
    setSourceImagePreview(null);
    setMaskBinding(null);
    if (!selectedSourceImage || !workspaceRoot) {
      return;
    }
    let alive = true;
    const reqPath = selectedSourceImage;
    const reqRoot = workspaceRoot;
    window.electronAPI
      .mediaReadAsset(reqPath, reqRoot)
      .then((res) => {
        if (!alive) return;
        if (res.success && res.dataUrl && res.mediaType === 'image') {
          setSourceImagePreview({ dataUrl: res.dataUrl, filePath: reqPath, workspaceRoot: reqRoot });
        } else {
          setSourceImagePreview(null);
        }
      })
      .catch(() => {
        if (alive) setSourceImagePreview(null);
      });
    return () => {
      alive = false;
    };
  }, [selectedSourceImage, workspaceRoot]);

  // Load source video preview & probe info for FFmpeg editor, strictly scoped to (workspaceRoot, selectedSourceVideo)
  useEffect(() => {
    setVideoClipState(null);
    setTrimStart('0');
    setTrimEnd('');
    if (!selectedSourceVideo || !workspaceRoot) {
      return;
    }
    let alive = true;
    const reqPath = selectedSourceVideo;
    const reqRoot = workspaceRoot;
    Promise.all([
      window.electronAPI.mediaReadAsset(reqPath, reqRoot).catch(() => ({
        success: false as const,
        dataUrl: undefined,
        mediaType: undefined,
      })),
      window.electronAPI.mediaProbe(reqPath, reqRoot).catch(() => ({
        success: false as const,
        info: undefined,
      })),
    ]).then(([asset, probe]) => {
      if (!alive) return;
      const previewUrl = asset.success && asset.dataUrl && asset.mediaType === 'video' ? asset.dataUrl : '';
      const probeInfo = probe.success && probe.info ? probe.info : null;
      setVideoClipState({
        filePath: reqPath,
        workspaceRoot: reqRoot,
        previewUrl,
        probe: probeInfo,
        loaded: true,
      });
      if (probeInfo?.durationSec !== undefined && Number.isFinite(probeInfo.durationSec)) {
        setTrimStart('0');
        setTrimEnd(probeInfo.durationSec.toFixed(2));
      }
    });
    return () => {
      alive = false;
    };
  }, [selectedSourceVideo, workspaceRoot]);

  const galleryImages = useMemo(() => gallery.filter((g) => g.mediaType === 'image'), [gallery]);
  const galleryVideos = useMemo(() => gallery.filter((g) => g.mediaType === 'video'), [gallery]);
  const visibleGallery = useMemo(() => {
    if (galleryFilter === 'all') return gallery;
    return gallery.filter((g) => g.mediaType === galleryFilter);
  }, [gallery, galleryFilter]);

  // Keep concat selection scoped to the active workspace and current gallery videos
  useEffect(() => {
    setConcatSelected([]);
    setCompareLeft('');
    setCompareRight('');
    setComparePairCache({});
    comparePairInFlightRef.current.clear();
  }, [workspaceRoot]);

  useEffect(() => {
    const validVideoPaths = new Set(galleryVideos.map((v) => v.filePath));
    setConcatSelected((prev) => {
      const next = prev.filter((p) => validVideoPaths.has(p));
      return next.length === prev.length ? prev : next;
    });
  }, [galleryVideos]);

  // Evict thumbnail cache entries that belong to another workspace or left the current gallery
  useEffect(() => {
    const activeKeys = new Set(
      workspaceRoot ? gallery.map((item) => thumbKey(workspaceRoot, item.filePath)) : [],
    );
    setThumbCache((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (activeKeys.has(k)) {
          next[k] = v;
        } else {
          changed = true;
          delete thumbBytesRef.current[k];
        }
      }
      if (!changed) return prev;
      thumbCacheRef.current = next;
      return next;
    });
  }, [gallery, workspaceRoot]);

  // Lazy-load image thumbnails when Gallery tab is active (deduped in-flight + bounded cache)
  useEffect(() => {
    if (activeSubTab !== 'gallery' || !workspaceRoot) return;
    let alive = true;
    const MAX_THUMB_ENTRIES = 48;
    const MAX_THUMB_TOTAL_BYTES = 32 * 1024 * 1024;
    const reqRoot = workspaceRoot;
    const toLoad = gallery
      .filter((item) => {
        if (item.mediaType !== 'image' || item.sizeBytes > 8 * 1024 * 1024) return false;
        const key = thumbKey(reqRoot, item.filePath);
        return !thumbCacheRef.current[key] && !thumbInFlightRef.current.has(key);
      })
      .slice(0, 24);

    for (const item of toLoad) {
      const key = thumbKey(reqRoot, item.filePath);
      thumbInFlightRef.current.add(key);
      window.electronAPI
        .mediaReadAsset(item.filePath, reqRoot)
        .then((res) => {
          if (!alive) return;
          if (res.success && res.dataUrl) {
            const url = res.dataUrl;
            const estBytes = url.length;
            setThumbCache((prev) => {
              const next: Record<string, string> = { ...prev, [key]: url };
              thumbBytesRef.current[key] = estBytes;
              const keys = Object.keys(next);
              let totalBytes = keys.reduce((acc, k) => acc + (thumbBytesRef.current[k] ?? next[k].length), 0);
              while (keys.length > MAX_THUMB_ENTRIES || totalBytes > MAX_THUMB_TOTAL_BYTES) {
                const oldest = keys.shift();
                if (!oldest || oldest === key) break;
                totalBytes -= thumbBytesRef.current[oldest] ?? next[oldest]?.length ?? 0;
                delete next[oldest];
                delete thumbBytesRef.current[oldest];
              }
              thumbCacheRef.current = next;
              return next;
            });
          }
        })
        .catch(() => {
          // ignore transient thumbnail read error
        })
        .finally(() => {
          thumbInFlightRef.current.delete(key);
        });
    }
    return () => {
      alive = false;
    };
  }, [activeSubTab, gallery, workspaceRoot]);

  // On-demand comparison pair loader so images > 8 MiB still load (or show clear preview limit error)
  useEffect(() => {
    if (!compareMode || activeSubTab !== 'gallery' || !workspaceRoot) return;
    let alive = true;
    const reqRoot = workspaceRoot;
    for (const targetPath of [compareLeft, compareRight]) {
      if (!targetPath) continue;
      const key = thumbKey(reqRoot, targetPath);
      if (thumbCacheRef.current[key]) continue;
      if (comparePairInFlightRef.current.has(key)) continue;
      if (comparePairCache[key]?.dataUrl || comparePairCache[key]?.error) continue;
      comparePairInFlightRef.current.add(key);
      setComparePairCache((prev) => ({ ...prev, [key]: { loading: true } }));
      window.electronAPI
        .mediaReadAsset(targetPath, reqRoot)
        .then((res) => {
          if (!alive) return;
          if (res.success && res.dataUrl) {
            setComparePairCache((prev) => ({ ...prev, [key]: { dataUrl: res.dataUrl } }));
          } else {
            setComparePairCache((prev) => ({
              ...prev,
              [key]: { error: res.error || 'Image exceeds preview limit and cannot be compared inline.' },
            }));
          }
        })
        .catch((err: unknown) => {
          if (!alive) return;
          setComparePairCache((prev) => ({
            ...prev,
            [key]: { error: err instanceof Error ? err.message : 'Failed to load image for comparison.' },
          }));
        })
        .finally(() => {
          comparePairInFlightRef.current.delete(key);
        });
    }
    return () => {
      alive = false;
    };
  }, [compareMode, activeSubTab, workspaceRoot, compareLeft, compareRight, comparePairCache]);

  const activeSourcePreviewUrl =
    sourceImagePreview &&
    sourceImagePreview.filePath === selectedSourceImage &&
    sourceImagePreview.workspaceRoot === workspaceRoot
      ? sourceImagePreview.dataUrl
      : '';

  const hasValidInpaintMask = Boolean(
    maskBinding &&
      maskBinding.dataUrl &&
      maskBinding.filePath === selectedSourceImage &&
      maskBinding.workspaceRoot === workspaceRoot,
  );

  const activeVideoClip =
    videoClipState &&
    videoClipState.filePath === selectedSourceVideo &&
    videoClipState.workspaceRoot === workspaceRoot
      ? videoClipState
      : null;

  const validConcatSelected = useMemo(() => {
    const allowed = new Set(galleryVideos.map((v) => v.filePath));
    return concatSelected.filter((p) => allowed.has(p));
  }, [concatSelected, galleryVideos]);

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
      unloadOllamaOnLocalRun: cfgUnloadOllama,
      autoStartLocal: cfgAutoStartLocal,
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

  const isLocalComfyEndpoint = health
    ? health.isLocal
    : /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test((config?.baseUrl || '').trim());
  const hasLocalComfy = Boolean(config?.localComfyDir?.trim()) && isLocalComfyEndpoint;
  const canAutoStartLocal = !health?.online && hasLocalComfy && config?.autoStartLocal !== false;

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
      const res = await runBusyOp(() =>
        window.electronAPI.mediaEditImageBasic({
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
        }),
      );
      if (!res) return;
      if (!res.success) {
        setBanner({ ok: false, text: res.error || 'Image edit failed' });
      } else {
        setBanner({ ok: true, text: `Saved edited image → ${res.relativePath}` });
        await refreshGallery(workspaceRoot);
      }
      return;
    }

    if (!health?.online && !canAutoStartLocal) {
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

    const trimmedCkpt = checkpoint.trim();
    const trimmedUnet = unetName.trim();
    const trimmedClip = clipName.trim();
    const trimmedClip2 = clipName2.trim();
    const trimmedVae = vaeName.trim();

    if (imageMode === 'txt2img' || imageMode === 'img2img' || imageMode === 'inpaint') {
      if (imageArchitecture === 'checkpoint') {
        if (!trimmedCkpt) {
          setBanner({ ok: false, text: 'Select or enter a ComfyUI checkpoint model.' });
          return;
        }
        if (inventory && inventory.checkpoints.length > 0 && !inventory.checkpoints.includes(trimmedCkpt)) {
          setBanner({ ok: false, text: `Selected checkpoint "${trimmedCkpt}" is not available on this ComfyUI server. Pick an installed model.` });
          return;
        }
      } else {
        if (!trimmedUnet) {
          setBanner({ ok: false, text: `Select or enter a diffusion UNET model for ${IMAGE_ARCH_PRESETS[imageArchitecture].shortLabel}.` });
          return;
        }
        if (!trimmedClip) {
          setBanner({ ok: false, text: `Select or enter a Text Encoder (CLIP) model for ${IMAGE_ARCH_PRESETS[imageArchitecture].shortLabel}.` });
          return;
        }
        if (!trimmedVae) {
          setBanner({ ok: false, text: `Select or enter a VAE model for ${IMAGE_ARCH_PRESETS[imageArchitecture].shortLabel}.` });
          return;
        }
      }
    }
    if (imageMode !== 'txt2img' && !selectedSourceImage) {
      setBanner({ ok: false, text: 'Select a source image from your workspace or Gallery.' });
      return;
    }
    if (imageMode === 'inpaint' && !hasValidInpaintMask) {
      setBanner({ ok: false, text: 'Paint an inpaint mask over the currently selected source image first.' });
      return;
    }
    const trimmedUpscaler = upscaleModel.trim();
    if (imageMode === 'upscale') {
      if (!trimmedUpscaler) {
        setBanner({ ok: false, text: 'Select an installed ComfyUI upscale model.' });
        return;
      }
      if (inventory && inventory.upscalers.length > 0 && !inventory.upscalers.includes(trimmedUpscaler)) {
        setBanner({ ok: false, text: `Selected upscaler "${trimmedUpscaler}" is not installed on this ComfyUI server.` });
        return;
      }
    }

    const parsedSeed = seed.trim() !== '' && Number.isFinite(Number(seed)) ? Number(seed) : undefined;
    const res = await runBusyOp(() =>
      window.electronAPI.mediaRunBuiltin({
        kind: kindMap[imageMode],
        workspaceRoot,
        imageParams: {
          prompt,
          negativePrompt,
          checkpoint: trimmedCkpt,
          architecture: imageArchitecture,
          ...(imageArchitecture !== 'checkpoint'
            ? {
                unetName: trimmedUnet,
                clipName: trimmedClip,
                clipName2: trimmedClip2 || undefined,
                vaeName: trimmedVae,
                guidance: imageArchitecture === 'flux' ? fluxGuidance : undefined,
                shift:
                  imageArchitecture === 'qwen-image' ||
                  imageArchitecture === 'qwen-image-edit' ||
                  imageArchitecture === 'sd35'
                    ? auraFlowShift
                    : undefined,
                hasGgufLoader: inventory?.hasGgufLoader,
                hasGgufClipLoader: inventory?.hasGgufClipLoader,
                hasFluxGuidance: inventory?.hasFluxGuidance,
                hasAuraFlowShift: inventory?.hasAuraFlowShift,
                hasQwenImageEditNode: inventory?.hasQwenImageEdit,
              }
            : {}),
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
          maskPngBase64: imageMode === 'inpaint' && hasValidInpaintMask ? maskBinding!.dataUrl : undefined,
          loraName: loraName || undefined,
          loraStrength,
          controlNetName: controlNetName || undefined,
          controlNetImagePath: controlNetImage || undefined,
          controlNetStrength,
          upscaleModel: trimmedUpscaler || undefined,
          rembgNodeClass: inventory?.rembgNodeClass || undefined,
        },
      }),
    );
    if (!res) return;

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
      const hasStart = trimStart.trim() !== '';
      const hasEnd = trimEnd.trim() !== '';
      const start = hasStart ? Number(trimStart) : NaN;
      const end = hasEnd ? Number(trimEnd) : NaN;
      if (hasStart && (!Number.isFinite(start) || start < 0)) {
        setBanner({ ok: false, text: 'Invalid trim start: enter a non-negative number of seconds.' });
        return;
      }
      if (hasEnd && (!Number.isFinite(end) || end <= 0)) {
        setBanner({ ok: false, text: 'Invalid trim end: enter a positive number of seconds.' });
        return;
      }
      if (Number.isFinite(start) && Number.isFinite(end) && end <= start) {
        setBanner({
          ok: false,
          text: `Invalid trim range: end (${end}s) must be greater than start (${start}s).`,
        });
        return;
      }
      const res = await runBusyOp(() =>
        window.electronAPI.mediaTransformVideo({
          inputPath: selectedSourceVideo,
          workspaceRoot,
          options: {
            ...(Number.isFinite(start) && start >= 0 ? { startSec: start } : {}),
            ...(Number.isFinite(end) && end > 0 ? { endSec: end } : {}),
            ...(exportWidth ? { width: Number(exportWidth) } : {}),
            ...(exportFps ? { fps: Number(exportFps) } : {}),
            ...(exportSpeed && Number(exportSpeed) !== 1 ? { speed: Number(exportSpeed) } : {}),
            muteAudio,
            format: exportFormat,
          },
        }),
      );
      if (!res) return;
      if (!res.success) {
        setBanner({ ok: false, text: res.error || 'Video export failed' });
      } else {
        setBanner({ ok: true, text: `Exported video → ${res.relativePath}` });
        await refreshGallery(workspaceRoot);
      }
      return;
    }

    if (!health?.online && !canAutoStartLocal) {
      setBanner({ ok: false, text: 'ComfyUI is offline. Start local ComfyUI or connect a Colab GPU server.' });
      setSetupOpen(true);
      return;
    }
    const trimmedVidCkpt = vidCheckpoint.trim();
    if (!trimmedVidCkpt) {
      setBanner({ ok: false, text: 'Select or enter a ComfyUI video checkpoint.' });
      return;
    }
    if (inventory && inventory.checkpoints.length > 0 && !inventory.checkpoints.includes(trimmedVidCkpt)) {
      setBanner({ ok: false, text: `Selected video checkpoint "${trimmedVidCkpt}" is not installed on this ComfyUI server.` });
      return;
    }
    if (videoMode === 'img2vid' && !selectedSourceImage) {
      setBanner({ ok: false, text: 'Select a start keyframe image for Image-to-Video.' });
      return;
    }

    const res = await runBusyOp(() =>
      window.electronAPI.mediaRunBuiltin({
        kind: videoMode === 'img2vid' ? 'video-img2vid' : 'video-txt2vid',
        workspaceRoot,
        videoParams: {
          prompt: vidPrompt,
          negativePrompt: vidNegPrompt,
          checkpoint: trimmedVidCkpt,
          engine: vidEngine,
          width: vidWidth,
          height: vidHeight,
          frames: vidFrames,
          fps: vidFps,
          steps: vidSteps,
          sourceImagePath: videoMode === 'img2vid' ? selectedSourceImage : undefined,
          hasVhsVideoCombine: inventory?.hasVhsVideoCombine ?? false,
        },
      }),
    );
    if (!res) return;

    if (!res.success) {
      setBanner({ ok: false, text: res.cancelled ? 'Video render cancelled.' : (res.error || 'Video render failed') });
    } else {
      const first = res.outputs?.[0];
      setBanner({ ok: true, text: `Rendered video → ${first?.relativePath ?? 'saved'}` });
      await refreshGallery(workspaceRoot);
      if (first) {
        setSelectedSourceVideo(first.filePath);
        if (onOpenAssetInEditor) {
          onOpenAssetInEditor(first.filePath);
        }
      }
    }
  };

  const handleExtractFrameToInpaint = async () => {
    if (!selectedSourceVideo || !workspaceRoot || !activeVideoClip?.loaded || !activeVideoClip.previewUrl) return;
    const reqPath = selectedSourceVideo;
    const t = videoPreviewRef.current?.currentTime ?? (Number(trimStart) || 0);
    const res = await runBusyOp(() =>
      window.electronAPI.mediaExtractFrame({
        inputPath: reqPath,
        timestampSec: Number.isFinite(t) ? t : 0,
        workspaceRoot,
      }),
    );
    if (!res) return;
    if (!res.success || !res.outputPath) {
      setBanner({ ok: false, text: res.error || 'Frame extraction failed' });
      return;
    }
    await refreshGallery(workspaceRoot);
    sendToImageStudio(res.outputPath, 'inpaint');
    setBanner({ ok: true, text: `Extracted frame at ${t.toFixed(2)}s → ready to inpaint!` });
  };

  const handleConcatSelected = async () => {
    if (validConcatSelected.length < 2 || !workspaceRoot) {
      setBanner({ ok: false, text: 'Select at least 2 clips from the current workspace to stitch together.' });
      return;
    }
    const res = await runBusyOp(() =>
      window.electronAPI.mediaConcatVideos({
        inputPaths: validConcatSelected,
        workspaceRoot,
      }),
    );
    if (!res) return;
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
    const { customWorkflowJson: draft, customWorkflowRevision: capturedRevision } = useMediaStore.getState();
    const seq = ++inspectSeqRef.current;
    try {
      const res = await window.electronAPI.mediaInspectWorkflow(draft);
      if (seq !== inspectSeqRef.current) return;
      const latest = useMediaStore.getState();
      if (latest.customWorkflowRevision !== capturedRevision || latest.customWorkflowJson !== draft) {
        return;
      }
      if (!res.success) {
        setInspectedRevision(null);
        setBanner({ ok: false, text: res.error || 'Invalid ComfyUI workflow JSON' });
        setWorkflowParams([]);
        setCustomWorkflowOverridesForRevision(capturedRevision, {});
        return;
      }
      const params = res.params ?? [];
      setInspectedRevision(capturedRevision);
      setWorkflowParams(params);
      const initial: Record<string, string | number | boolean> = {};
      for (const p of params) {
        initial[`${p.nodeId}.${p.inputKey}`] = p.currentValue;
      }
      setCustomWorkflowOverridesForRevision(capturedRevision, initial);
      setBanner({ ok: true, text: `Loaded ${res.nodeCount} nodes · ${params.length} editable parameters.` });
    } catch (err) {
      if (seq !== inspectSeqRef.current) return;
      const latest = useMediaStore.getState();
      if (latest.customWorkflowRevision !== capturedRevision || latest.customWorkflowJson !== draft) {
        return;
      }
      setInspectedRevision(null);
      setWorkflowParams([]);
      setCustomWorkflowOverridesForRevision(capturedRevision, {});
      setBanner({ ok: false, text: err instanceof Error ? err.message : 'Failed to inspect workflow JSON' });
    }
  };

  const handleRunCustomWorkflow = async () => {
    if (!workspaceRoot) {
      setBanner({ ok: false, text: 'Open a workspace folder first.' });
      return;
    }
    setBanner(null);
    const { customWorkflowJson: currentJson, customWorkflowOverrides: currentOverrides } = useMediaStore.getState();
    const res = await runBusyOp(() =>
      window.electronAPI.mediaRunCustomWorkflow({
        rawJson: currentJson,
        overrides: currentOverrides,
        workspaceRoot,
      }),
    );
    if (!res) return;
    if (!res.success) {
      setBanner({ ok: false, text: res.error || 'Custom workflow failed' });
    } else {
      const first = res.outputs?.[0];
      setBanner({ ok: true, text: `Custom workflow saved ${res.outputs?.length ?? 0} file(s).` });
      await refreshGallery(workspaceRoot);
      if (first && onOpenAssetInEditor) {
        onOpenAssetInEditor(first.filePath);
      }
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

  const isStandby = canAutoStartLocal && !isLocalBooting;
  const latestLocalLog = getLatestComfyLogLine(localProcess);
  const hasLocalCrash =
    !health?.online &&
    !isLocalBooting &&
    localProcess?.lastExitCode !== undefined &&
    localProcess?.lastExitCode !== null &&
    localProcess.lastExitCode !== 0;

  return (
    <div className="flex flex-col h-full bg-base text-text text-xs overflow-hidden">
      {/* Header */}
      <div className="px-3 py-2 bg-mantle border-b border-surface0 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-semibold text-sm text-mauve">🎬 Media Studio</span>
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
              health?.online
                ? 'bg-green/20 text-green'
                : isLocalBooting
                  ? 'bg-blue/20 text-blue'
                  : isStandby
                    ? 'bg-teal/20 text-teal'
                    : 'bg-red/20 text-red'
            }`}
            title={
              health?.online
                ? health.baseUrl
                : isLocalBooting
                  ? (latestLocalLog || 'Local ComfyUI process is starting…')
                  : isStandby
                    ? `Local ComfyUI ready at ${config?.localComfyDir} — starts automatically when generating (keeps VRAM free when idle)`
                    : (health?.error || health?.baseUrl || 'ComfyUI status')
            }
          >
            {health?.online
              ? `● ComfyUI${health.gpuName ? ` · ${health.gpuName.slice(0, 18)}` : ''}`
              : isLocalBooting
                ? `◌ ComfyUI Starting…${startupElapsedSec > 0 ? ` (${startupElapsedSec}s)` : ''}`
                : isStandby
                  ? '○ ComfyUI Standby'
                  : '○ ComfyUI Offline'}
          </span>
          {!health?.online && !isLocalBooting && hasLocalComfy && (
            <button
              type="button"
              disabled={startingLocal}
              onClick={() => void handleStartLocal(undefined, false)}
              className="px-1.5 py-0.5 rounded bg-green/20 hover:bg-green/30 text-[10px] text-green font-medium disabled:opacity-45"
              title="Launch local ComfyUI now to browse checkpoints or open the Live Graph"
            >
              ▶ Start
            </button>
          )}
          {isLocalBooting && (
            <button
              type="button"
              onClick={() => void handleStopLocal()}
              className="px-1.5 py-0.5 rounded bg-red/20 hover:bg-red/30 text-[10px] text-red font-medium"
              title="Cancel and stop local ComfyUI startup"
            >
              ■ Stop
            </button>
          )}
          {localProcess && localProcess.logs.length > 0 && (
            <button
              type="button"
              onClick={() => setShowLocalLogs((v) => !v)}
              className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                hasLocalCrash
                  ? 'bg-red/20 text-red hover:bg-red/30'
                  : showLocalLogs
                    ? 'bg-mauve/25 text-mauve'
                    : 'bg-surface0 text-subtext1 hover:bg-surface1'
              }`}
              title="Toggle local ComfyUI stdout/stderr logs"
            >
              {hasLocalCrash ? '⚠ Logs' : '📋 Logs'}
            </button>
          )}
          {vramLabel && <span className="text-[10px] text-subtext0">{vramLabel}</span>}
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] ${
              ffmpeg?.ffmpeg ? 'bg-blue/15 text-blue' : 'bg-yellow/15 text-yellow'
            }`}
            title={ffmpeg?.ffmpegVersion || 'Install ffmpeg via ./install.sh or your system package manager'}
          >
            {ffmpeg?.ffmpeg ? 'FFmpeg ✓' : 'FFmpeg missing'}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => openComfyGraphTab(health?.online || isLocalBooting ? 'live' : 'canvas')}
            className="px-2 py-0.5 rounded bg-mauve/20 hover:bg-mauve/30 text-[11px] text-mauve font-medium"
            title="Open full-screen ComfyUI Live Graph & Vibe Node Canvas in center tab"
          >
            🕸️ Node Graph
          </button>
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
                  placeholder="/home/user/.local/share/vibe/ComfyUI"
                  className="input text-xs flex-1"
                />
                {localProcess?.running || isLocalBooting ? (
                  <button
                    type="button"
                    onClick={() => void handleStopLocal()}
                    className="px-2 py-1 rounded bg-red/20 text-red hover:bg-red/30"
                  >
                    Stop Local
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={startingLocal}
                    onClick={() => void handleStartLocal(cfgLocalDir || undefined, true)}
                    className="px-2 py-1 rounded bg-green/20 text-green hover:bg-green/30 disabled:opacity-45"
                  >
                    Start Local
                  </button>
                )}
              </div>
            </label>
          </div>

          <div className="flex items-end justify-between gap-2">
            <div className="space-y-1">
              <label className="flex items-center gap-1.5 text-subtext1">
                <input
                  type="checkbox"
                  checked={cfgAutoStartLocal}
                  onChange={(e) => setCfgAutoStartLocal(e.target.checked)}
                  className="accent-mauve"
                />
                Auto-start local ComfyUI on demand (keeps VRAM free when idle)
              </label>
              <label className="flex items-center gap-1.5 text-subtext1">
                <input
                  type="checkbox"
                  checked={cfgAutoFreeVram}
                  onChange={(e) => setCfgAutoFreeVram(e.target.checked)}
                  className="accent-mauve"
                />
                Auto-free ComfyUI VRAM after local renders (shares GPU cleanly with Ollama / llama.cpp)
              </label>
              <label className="flex items-center gap-1.5 text-subtext1">
                <input
                  type="checkbox"
                  checked={cfgUnloadOllama}
                  onChange={(e) => setCfgUnloadOllama(e.target.checked)}
                  className="accent-mauve"
                />
                Unload same-host local Ollama models before local ComfyUI runs (skipped for remote/LAN ComfyUI)
              </label>
            </div>
            <button
              type="button"
              onClick={() => void handleSaveSetup()}
              className="px-3 py-1 rounded bg-mauve/25 text-mauve hover:bg-mauve/35 font-medium shrink-0"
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

      {/* Live Local ComfyUI Startup Progress Strip */}
      {isLocalBooting && (
        <div className="px-3 py-1.5 bg-blue/10 border-b border-blue/25 flex items-center justify-between gap-2 text-[11px]">
          <div className="min-w-0 flex items-center gap-2">
            <span className="text-blue font-medium shrink-0">
              ◌ Starting local ComfyUI ({startupElapsedSec}s)…
            </span>
            {latestLocalLog && (
              <span className="text-subtext0 font-mono text-[10px] truncate" title={latestLocalLog}>
                {latestLocalLog}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {localProcess && localProcess.logs.length > 0 && (
              <button
                type="button"
                onClick={() => setShowLocalLogs((v) => !v)}
                className="px-1.5 py-0.5 rounded bg-surface0 text-subtext1 hover:text-text text-[10px]"
              >
                {showLocalLogs ? 'Hide Logs' : 'View Logs'}
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleStopLocal()}
              className="px-1.5 py-0.5 rounded bg-red/20 text-red hover:bg-red/30 text-[10px]"
            >
              ■ Stop
            </button>
          </div>
        </div>
      )}

      {/* Collapsible Local ComfyUI Process Logs */}
      {showLocalLogs && localProcess && localProcess.logs.length > 0 && (
        <div className="px-3 py-2 bg-crust border-b border-surface1 space-y-1">
          <div className="flex items-center justify-between text-[10px] text-subtext0">
            <span className="font-medium text-subtext1">
              Local ComfyUI Output
              {localProcess.pid ? ` (PID ${localProcess.pid})` : ''}
              {localProcess.lastExitCode !== undefined && localProcess.lastExitCode !== null
                ? ` · exit code ${localProcess.lastExitCode}`
                : ''}
            </span>
            <div className="flex items-center gap-1.5">
              {!health?.online && !isLocalBooting && hasLocalComfy && (
                <button
                  type="button"
                  onClick={() => void handleStartLocal(undefined, false)}
                  className="px-1.5 py-0.5 rounded bg-green/20 text-green hover:bg-green/30"
                >
                  ↻ Retry Start
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowLocalLogs(false)}
                className="px-1 text-subtext0 hover:text-text"
              >
                ×
              </button>
            </div>
          </div>
          <pre className="max-h-36 overflow-y-auto text-[10px] font-mono text-subtext1 bg-base/80 border border-surface0 rounded p-2 whitespace-pre-wrap break-all">
            {localProcess.logs.slice(-60).join('\n')}
          </pre>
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

                {imageMode === 'inpaint' && activeSourcePreviewUrl && (
                  <MaskCanvas
                    key={`${workspaceRoot}\0${selectedSourceImage}`}
                    imageDataUrl={activeSourcePreviewUrl}
                    onMaskChange={(dataUrl) =>
                      setMaskBinding(
                        dataUrl
                          ? { dataUrl, filePath: selectedSourceImage, workspaceRoot }
                          : null,
                      )
                    }
                  />
                )}
                {imageMode !== 'inpaint' && activeSourcePreviewUrl && (
                  <img
                    src={activeSourcePreviewUrl}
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
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-subtext0">Prompt</span>
                    <button
                      type="button"
                      disabled={!prompt.trim() || enhancingPrompt || busy}
                      onClick={() => void handleEnhancePrompt()}
                      className="px-2 py-0.5 rounded bg-mauve/20 text-mauve hover:bg-mauve/30 disabled:opacity-40 text-[10px] font-medium"
                      title="Expand your prompt using Vibe's active LLM"
                    >
                      {enhancingPrompt ? '✨ Enhancing…' : '✨ Enhance Prompt'}
                    </button>
                  </div>
                  <textarea
                    rows={3}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="Describe the image to generate or edit…"
                    className="input text-xs w-full"
                  />
                </div>

                <label className="block">
                  <span className="text-[11px] text-subtext0">Negative Prompt</span>
                  <input
                    value={negativePrompt}
                    onChange={(e) => setNegativePrompt(e.target.value)}
                    placeholder={imageArchitecture === 'checkpoint' ? 'blurry, low quality…' : 'Optional (often left empty for Qwen-Image / Flux)'}
                    className="input text-xs w-full mt-0.5"
                  />
                </label>

                <div className="space-y-2 p-2 rounded border border-surface1 bg-mantle/50">
                  <label className="block">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] text-subtext0">Pipeline / Architecture</span>
                      {inventory?.hasGgufLoader && (
                        <span className="text-[10px] text-green">GGUF loader detected</span>
                      )}
                    </div>
                    <select
                      value={imageArchitecture}
                      onChange={(e) => handleSelectArchitecture(e.target.value as ImageArch)}
                      className="input text-xs w-full mt-0.5"
                    >
                      {(Object.keys(IMAGE_ARCH_PRESETS) as ImageArch[]).map((archId) => (
                        <option key={archId} value={archId}>
                          {IMAGE_ARCH_PRESETS[archId].label}
                        </option>
                      ))}
                    </select>
                  </label>

                  {imageArchitecture === 'checkpoint' ? (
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
                          placeholder="e.g. sd_xl_base_1.0.safetensors"
                          className="input text-xs w-full mt-0.5"
                        />
                      )}
                    </label>
                  ) : (
                    <div className="space-y-1.5">
                      <label className="block">
                        <span className="text-[11px] text-subtext0">Diffusion Model (UNET / GGUF)</span>
                        {allAvailableUnets.length > 0 ? (
                          <select value={unetName} onChange={(e) => setUnetName(e.target.value)} className="input text-xs w-full mt-0.5 font-mono">
                            <option value="">Select UNET / GGUF…</option>
                            {allAvailableUnets.map((u) => (
                              <option key={u} value={u}>{u}</option>
                            ))}
                          </select>
                        ) : (
                          <input
                            value={unetName}
                            onChange={(e) => setUnetName(e.target.value)}
                            placeholder={
                              imageArchitecture.startsWith('qwen')
                                ? 'e.g. qwen-image-Q4_K_M.gguf or qwen_image_fp8_e4m3fn.safetensors'
                                : imageArchitecture === 'flux'
                                  ? 'e.g. flux1-dev-fp8.safetensors or flux1-dev-Q4_K_S.gguf'
                                  : 'e.g. sd3.5_large.safetensors'
                            }
                            className="input text-xs w-full mt-0.5 font-mono"
                          />
                        )}
                      </label>

                      <div className={`grid gap-1.5 ${IMAGE_ARCH_PRESETS[imageArchitecture].dualClip ? 'grid-cols-2' : 'grid-cols-1'}`}>
                        <label className="block">
                          <span className="text-[11px] text-subtext0">
                            {IMAGE_ARCH_PRESETS[imageArchitecture].dualClip ? 'Text Encoder 1 (T5 / CLIP-G)' : 'Text Encoder (CLIP / Qwen2.5-VL)'}
                          </span>
                          {allAvailableClips.length > 0 ? (
                            <select value={clipName} onChange={(e) => setClipName(e.target.value)} className="input text-xs w-full mt-0.5 font-mono">
                              <option value="">Select Text Encoder…</option>
                              {allAvailableClips.map((c) => (
                                <option key={c} value={c}>{c}</option>
                              ))}
                            </select>
                          ) : (
                            <input
                              value={clipName}
                              onChange={(e) => setClipName(e.target.value)}
                              placeholder={
                                imageArchitecture.startsWith('qwen')
                                  ? 'qwen_2.5_vl_7b_fp8_scaled.safetensors'
                                  : 't5xxl_fp8_e4m3fn.safetensors'
                              }
                              className="input text-xs w-full mt-0.5 font-mono"
                            />
                          )}
                        </label>

                        {IMAGE_ARCH_PRESETS[imageArchitecture].dualClip && (
                          <label className="block">
                            <span className="text-[11px] text-subtext0">Text Encoder 2 (CLIP-L, optional)</span>
                            {allAvailableClips.length > 0 ? (
                              <select value={clipName2} onChange={(e) => setClipName2(e.target.value)} className="input text-xs w-full mt-0.5 font-mono">
                                <option value="">None (single CLIP)</option>
                                {allAvailableClips.map((c) => (
                                  <option key={c} value={c}>{c}</option>
                                ))}
                              </select>
                            ) : (
                              <input
                                value={clipName2}
                                onChange={(e) => setClipName2(e.target.value)}
                                placeholder="clip_l.safetensors"
                                className="input text-xs w-full mt-0.5 font-mono"
                              />
                            )}
                          </label>
                        )}
                      </div>

                      <div className="grid grid-cols-2 gap-1.5">
                        <label className="block">
                          <span className="text-[11px] text-subtext0">VAE</span>
                          {allAvailableVaes.length > 0 ? (
                            <select value={vaeName} onChange={(e) => setVaeName(e.target.value)} className="input text-xs w-full mt-0.5 font-mono">
                              <option value="">Select VAE…</option>
                              {allAvailableVaes.map((v) => (
                                <option key={v} value={v}>{v}</option>
                              ))}
                            </select>
                          ) : (
                            <input
                              value={vaeName}
                              onChange={(e) => setVaeName(e.target.value)}
                              placeholder={imageArchitecture.startsWith('qwen') ? 'qwen_image_vae.safetensors' : 'ae.safetensors'}
                              className="input text-xs w-full mt-0.5 font-mono"
                            />
                          )}
                        </label>

                        {imageArchitecture === 'flux' ? (
                          <label className="block">
                            <span className="text-[11px] text-subtext0">Flux Guidance</span>
                            <input
                              type="number"
                              step="0.5"
                              value={fluxGuidance}
                              onChange={(e) => setFluxGuidance(Number(e.target.value))}
                              className="input text-xs w-full mt-0.5"
                            />
                          </label>
                        ) : (
                          <label className="block">
                            <span className="text-[11px] text-subtext0">AuraFlow Shift</span>
                            <input
                              type="number"
                              step="0.1"
                              value={auraFlowShift}
                              onChange={(e) => setAuraFlowShift(Number(e.target.value))}
                              className="input text-xs w-full mt-0.5"
                            />
                          </label>
                        )}
                      </div>

                      {unetName.toLowerCase().endsWith('.gguf') && inventory && !inventory.hasGgufLoader && (
                        <p className="text-[10px] text-yellow bg-yellow/10 border border-yellow/25 rounded px-2 py-1">
                          ⚠ Selected UNET is a GGUF file, but ComfyUI-GGUF (<span className="font-mono">UnetLoaderGGUF</span>) was not detected on this server. Install <span className="font-mono">city96/ComfyUI-GGUF</span> or choose a <span className="font-mono">.safetensors</span> UNET.
                        </p>
                      )}
                    </div>
                  )}
                </div>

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
              disabled={busy || (imageMode === 'inpaint' && !hasValidInpaintMask)}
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

                {activeVideoClip?.previewUrl ? (
                  <div className="space-y-1.5">
                    <video
                      key={`${workspaceRoot}\0${activeVideoClip.filePath}`}
                      ref={videoPreviewRef}
                      src={activeVideoClip.previewUrl}
                      controls
                      className="w-full max-h-48 rounded bg-crust"
                    />
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-subtext0">
                        {activeVideoClip.probe?.width && activeVideoClip.probe?.height
                          ? `${activeVideoClip.probe.width}×${activeVideoClip.probe.height}`
                          : ''}
                        {activeVideoClip.probe?.durationSec !== undefined
                          ? ` · ${activeVideoClip.probe.durationSec.toFixed(2)}s`
                          : ''}
                        {activeVideoClip.probe?.fps ? ` · ${activeVideoClip.probe.fps}fps` : ''}
                      </span>
                      <button
                        type="button"
                        disabled={busy || !activeVideoClip.loaded}
                        onClick={() => void handleExtractFrameToInpaint()}
                        className="px-2 py-0.5 rounded bg-pink/20 text-pink hover:bg-pink/30 disabled:opacity-40"
                      >
                        📸 Extract Current Frame → Inpaint
                      </button>
                    </div>
                  </div>
                ) : selectedSourceVideo && !activeVideoClip ? (
                  <div className="text-[11px] text-subtext0 py-2">Loading selected clip preview…</div>
                ) : null}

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
                      disabled={busy || validConcatSelected.length < 2}
                      onClick={() => void handleConcatSelected()}
                      className="px-3 py-1 rounded bg-green/20 text-green hover:bg-green/30 disabled:opacity-40 text-[11px] font-medium"
                    >
                      Merge {validConcatSelected.length} Clips → MP4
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
                      {selectedSourceImage && !galleryImages.some((g) => g.filePath === selectedSourceImage) && (
                        <option value={selectedSourceImage}>{selectedSourceImage}</option>
                      )}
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
                      onChange={(e) => {
                        userSelectedVidEngineRef.current = true;
                        setVidEngine(e.target.value as 'ltx' | 'wan' | 'animatediff');
                      }}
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

        {/* ═══ CUSTOM WORKFLOWS & VISUAL NODE GRAPH ═══ */}
        {activeSubTab === 'workflows' && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[11px] text-subtext0">
                Visual Node Graph &amp; <code>workflow_api.json</code>:
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => openComfyGraphTab('live')}
                  className="px-2 py-0.5 rounded bg-mauve/25 text-mauve hover:bg-mauve/35 text-[11px] font-medium shrink-0"
                  title="Open the live ComfyUI visual node editor directly inside a Vibe tab"
                >
                  🌐 Open Live Graph Tab
                </button>
                {config?.baseUrl && (
                  <button
                    type="button"
                    onClick={() => void window.electronAPI.openExternal(config.baseUrl)}
                    className="px-1.5 py-0.5 rounded bg-surface0 text-blue hover:bg-surface1 text-[11px] shrink-0"
                    title="Open ComfyUI in external system browser"
                  >
                    ↗
                  </button>
                )}
              </div>
            </div>

            {/* Quick-load any built-in workflow as an editable visual graph */}
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10px] text-overlay1 mr-0.5">Load Preset:</span>
              {(
                [
                  { kind: 'image-txt2img', label: 'Txt2Img' },
                  { kind: 'image-img2img', label: 'Img2Img' },
                  { kind: 'image-inpaint', label: 'Inpaint' },
                  { kind: 'image-upscale', label: 'Upscale' },
                  { kind: 'video-txt2vid', label: 'LTX Video' },
                ] as const
              ).map((preset) => (
                <button
                  key={preset.kind}
                  type="button"
                  onClick={() => void handleLoadBuiltinPreset(preset.kind)}
                  className="px-1.5 py-0.5 rounded bg-surface0 text-subtext1 hover:text-text hover:bg-surface1 text-[10px]"
                >
                  {preset.label}
                </button>
              ))}
            </div>

            {/* Interactive Vibe-native Node Graph Canvas */}
            {customJson.trim() && (
              <WorkflowGraphCanvas
                compact
                rawJson={customJson}
                overrides={workflowOverrides}
                onOverrideChange={(key, val) => setCustomWorkflowOverride(key, val)}
                activeNodeId={activeJob?.status === 'running' ? activeJob.node : null}
                onOpenFullTab={() => openComfyGraphTab('canvas')}
              />
            )}

            <textarea
              rows={5}
              value={customJson}
              onChange={(e) => updateCustomJson(e.target.value)}
              placeholder='{"1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "..."}}}'
              className="input text-[11px] font-mono w-full"
            />

            <div className="flex gap-2">
              <button
                type="button"
                onClick={async () => {
                  await pickWorkspaceFile(['json'], async (p) => {
                    const r = await window.electronAPI.readFile(p);
                    if (r.success && r.content) updateCustomJson(r.content);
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

            {workflowParams.length > 0 && inspectedRevision === customWorkflowRevision && (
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
                          onChange={(e) => setCustomWorkflowOverride(key, e.target.checked, inspectedRevision)}
                          className="ml-2 accent-mauve"
                        />
                      ) : p.multiline ? (
                        <textarea
                          rows={2}
                          value={String(val)}
                          onChange={(e) => setCustomWorkflowOverride(key, e.target.value, inspectedRevision)}
                          className="input text-xs w-full mt-0.5"
                        />
                      ) : (
                        <input
                          type={p.valueType === 'number' ? 'number' : 'text'}
                          value={String(val)}
                          onChange={(e) =>
                            setCustomWorkflowOverride(
                              key,
                              p.valueType === 'number' ? Number(e.target.value) : e.target.value,
                              inspectedRevision,
                            )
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
            {compareMode && galleryImages.length >= 2 && (() => {
              const leftKey = compareLeft ? thumbKey(workspaceRoot, compareLeft) : '';
              const rightKey = compareRight ? thumbKey(workspaceRoot, compareRight) : '';
              const leftUrl = (leftKey && (thumbCache[leftKey] || comparePairCache[leftKey]?.dataUrl)) || '';
              const rightUrl = (rightKey && (thumbCache[rightKey] || comparePairCache[rightKey]?.dataUrl)) || '';
              const compareErr =
                (leftKey && comparePairCache[leftKey]?.error) ||
                (rightKey && comparePairCache[rightKey]?.error) ||
                '';
              const compareLoading = Boolean(
                (leftKey && comparePairCache[leftKey]?.loading) ||
                  (rightKey && comparePairCache[rightKey]?.loading),
              );
              return (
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
                  {leftUrl && rightUrl ? (
                    <div className="relative w-full h-48 overflow-hidden rounded bg-crust select-none">
                      <img src={rightUrl} alt="After" className="absolute inset-0 w-full h-full object-contain" />
                      <div
                        className="absolute inset-0 overflow-hidden"
                        style={{ clipPath: `inset(0 ${100 - compareSplit}% 0 0)` }}
                      >
                        <img src={leftUrl} alt="Before" className="w-full h-full object-contain" />
                      </div>
                      <div
                        className="absolute top-0 bottom-0 w-0.5 bg-mauve pointer-events-none"
                        style={{ left: `${compareSplit}%` }}
                      />
                    </div>
                  ) : compareErr ? (
                    <div className="p-3 rounded bg-crust text-[11px] text-yellow text-center">
                      {compareErr}
                    </div>
                  ) : compareLoading ? (
                    <div className="p-3 rounded bg-crust text-[11px] text-subtext0 text-center">
                      Loading high-resolution comparison preview…
                    </div>
                  ) : null}
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={compareSplit}
                    onChange={(e) => setCompareSplit(Number(e.target.value))}
                    className="w-full accent-mauve"
                  />
                </div>
              );
            })()}

            {visibleGallery.length === 0 ? (
              <div className="text-center py-8 text-subtext0 text-xs">
                No media files in <code className="text-blue">{galleryOutputDir}</code> yet. Generate an image or video to populate the gallery.
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {visibleGallery.map((item) => {
                  const itemThumb = thumbCache[thumbKey(workspaceRoot, item.filePath)];
                  return (
                  <div key={item.filePath} className="rounded border border-surface1 bg-mantle/60 overflow-hidden flex flex-col">
                    <button
                      type="button"
                      onClick={() => onOpenAssetInEditor?.(item.filePath)}
                      className="relative h-28 bg-crust flex items-center justify-center overflow-hidden group"
                      title={`Open ${item.filename} in Media Viewer`}
                    >
                      {item.mediaType === 'image' && itemThumb ? (
                        <img src={itemThumb} alt={item.filename} className="w-full h-full object-cover group-hover:scale-105 transition-transform" />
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

export default MediaPanel;
