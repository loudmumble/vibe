/**
 * workflow-registry.ts — Built-in ComfyUI API-format workflow builders for Image & Video
 * creation/editing, plus custom `workflow_api.json` validation & parameter extraction.
 */

export type ComfyPromptGraph = Record<
  string,
  {
    class_type: string;
    inputs: Record<string, unknown>;
    _meta?: { title?: string };
  }
>;

export type BuiltinWorkflowKind =
  | 'image-txt2img'
  | 'image-img2img'
  | 'image-inpaint'
  | 'image-upscale'
  | 'image-rembg'
  | 'video-txt2vid'
  | 'video-img2vid';

export type ImageArchitecture =
  | 'checkpoint'
  | 'qwen-image'
  | 'qwen-image-edit'
  | 'flux'
  | 'sd35';

export interface ImageArchitecturePreset {
  id: ImageArchitecture;
  label: string;
  description: string;
  usesSplitLoaders: boolean;
  dualClipRecommended: boolean;
  defaultSteps: number;
  defaultCfg: number;
  defaultSampler: string;
  defaultScheduler: string;
  defaultGuidance?: number;
  defaultShift?: number;
  defaultNegativePrompt: string;
}

export const IMAGE_ARCHITECTURE_PRESETS: Record<ImageArchitecture, ImageArchitecturePreset> = {
  checkpoint: {
    id: 'checkpoint',
    label: 'Classic Checkpoint (SDXL / SD1.5)',
    description: 'Single-file checkpoint via CheckpointLoaderSimple',
    usesSplitLoaders: false,
    dualClipRecommended: false,
    defaultSteps: 24,
    defaultCfg: 5.5,
    defaultSampler: 'euler',
    defaultScheduler: 'normal',
    defaultNegativePrompt: 'blurry, low quality, distorted, watermark',
  },
  'qwen-image': {
    id: 'qwen-image',
    label: 'Qwen-Image (Split UNET + Qwen2.5-VL CLIP)',
    description: 'Modern 16-channel split-loader pipeline with ModelSamplingAuraFlow and GGUF auto-routing',
    usesSplitLoaders: true,
    dualClipRecommended: false,
    defaultSteps: 20,
    defaultCfg: 4.0,
    defaultSampler: 'euler',
    defaultScheduler: 'simple',
    defaultShift: 3.1,
    defaultNegativePrompt: '',
  },
  'qwen-image-edit': {
    id: 'qwen-image-edit',
    label: 'Qwen-Image-Edit (Instruction Editing)',
    description: 'Instruction-driven image editing with Qwen-Image split loaders and AuraFlow sampling',
    usesSplitLoaders: true,
    dualClipRecommended: false,
    defaultSteps: 20,
    defaultCfg: 4.0,
    defaultSampler: 'euler',
    defaultScheduler: 'simple',
    defaultShift: 3.1,
    defaultNegativePrompt: '',
  },
  flux: {
    id: 'flux',
    label: 'Flux.1 (Split UNET + Dual CLIP T5/CLIP-L)',
    description: 'Flux Dev / Schnell split-loader workflow with FluxGuidance and 16-channel VAE',
    usesSplitLoaders: true,
    dualClipRecommended: true,
    defaultSteps: 20,
    defaultCfg: 1.0,
    defaultSampler: 'euler',
    defaultScheduler: 'simple',
    defaultGuidance: 3.5,
    defaultNegativePrompt: '',
  },
  sd35: {
    id: 'sd35',
    label: 'SD 3.5 (Split UNET + Dual CLIP + AuraFlow)',
    description: 'Stable Diffusion 3.5 split-loader pipeline with 16-channel latent and AuraFlow shift',
    usesSplitLoaders: true,
    dualClipRecommended: true,
    defaultSteps: 28,
    defaultCfg: 4.5,
    defaultSampler: 'dpmpp_2m',
    defaultScheduler: 'sgm_uniform',
    defaultShift: 3.0,
    defaultNegativePrompt: 'blurry, low quality, distorted',
  },
};

export interface SplitLoaderInventorySlice {
  unets?: string[];
  ggufUnets?: string[];
  clips?: string[];
  ggufClips?: string[];
  vaes?: string[];
}

export interface SplitLoaderDefaults {
  unetName: string;
  clipName: string;
  clipName2: string;
  vaeName: string;
}

/**
 * Pick best-matching UNET, CLIP(s), and VAE from a ComfyUI server's inventory
 * for a given split-loader architecture.
 */
export function pickSplitLoaderDefaults(
  architecture: ImageArchitecture,
  inv: SplitLoaderInventorySlice | null | undefined,
): SplitLoaderDefaults {
  if (!inv || architecture === 'checkpoint') {
    return { unetName: '', clipName: '', clipName2: '', vaeName: '' };
  }
  const allUnets = [...(inv.unets ?? []), ...(inv.ggufUnets ?? [])];
  const allClips = [...(inv.clips ?? []), ...(inv.ggufClips ?? [])];
  const allVaes = inv.vaes ?? [];

  const pickByPatterns = (list: string[], patterns: RegExp[]): string => {
    for (const pat of patterns) {
      const hit = list.find((name) => pat.test(name));
      if (hit) return hit;
    }
    return list[0] ?? '';
  };

  if (architecture === 'qwen-image' || architecture === 'qwen-image-edit') {
    const unetPatterns =
      architecture === 'qwen-image-edit'
        ? [/qwen[-_ ]?image[-_ ]?edit/i, /qwen[-_ ]?image/i, /qwen/i]
        : [/qwen[-_ ]?image(?!.*edit)/i, /qwen[-_ ]?image/i, /qwen/i];
    return {
      unetName: pickByPatterns(allUnets, unetPatterns),
      clipName: pickByPatterns(allClips, [/qwen.*vl/i, /qwen/i]),
      clipName2: '',
      vaeName: pickByPatterns(allVaes, [/qwen/i, /ae\.safetensors/i]),
    };
  }

  if (architecture === 'flux') {
    const clip1 = pickByPatterns(allClips, [/t5xxl/i, /t5/i]);
    const clip2 =
      allClips.find((c) => /clip[-_ ]?l/i.test(c) && c !== clip1) ??
      allClips.find((c) => c !== clip1) ??
      '';
    return {
      unetName: pickByPatterns(allUnets, [/flux/i]),
      clipName: clip1,
      clipName2: clip2,
      vaeName: pickByPatterns(allVaes, [/\bae\b/i, /flux/i]),
    };
  }

  // sd35
  const clip1 = pickByPatterns(allClips, [/t5xxl/i, /clip[-_ ]?g/i, /t5/i]);
  const clip2 =
    allClips.find((c) => /clip[-_ ]?l/i.test(c) && c !== clip1) ??
    allClips.find((c) => c !== clip1) ??
    '';
  return {
    unetName: pickByPatterns(allUnets, [/sd3/i]),
    clipName: clip1,
    clipName2: clip2,
    vaeName: pickByPatterns(allVaes, [/sd3/i, /\bae\b/i]),
  };
}

export interface ImageGenerationParams {
  prompt: string;
  negativePrompt?: string;
  checkpoint: string;
  /** Model architecture preset ('checkpoint' default = classic CheckpointLoaderSimple). */
  architecture?: ImageArchitecture;
  /** Split-loader diffusion UNET/DiT model (.safetensors or .gguf). */
  unetName?: string;
  /** Split-loader primary text encoder (CLIP / Qwen2.5-VL / T5-XXL). */
  clipName?: string;
  /** Optional secondary text encoder for DualCLIPLoader (Flux / SD3.5 CLIP-L). */
  clipName2?: string;
  /** Split-loader VAE filename (e.g. qwen_image_vae.safetensors, ae.safetensors). */
  vaeName?: string;
  /** Optional UNET weight_dtype ('default' | 'fp8_e4m3fn' | 'fp8_e4m3fn_fast' | 'fp8_e5m2'). */
  weightDtype?: string;
  /** FluxGuidance distilled CFG value (default 3.5 for Flux). */
  guidance?: number;
  /** ModelSamplingAuraFlow shift parameter (default 3.1 for Qwen-Image, 3.0 for SD3.5). */
  shift?: number;
  /** Server inventory flags for fail-closed validation and optimal node selection. */
  hasGgufLoader?: boolean;
  hasGgufClipLoader?: boolean;
  hasFluxGuidance?: boolean;
  hasAuraFlowShift?: boolean;
  hasQwenImageEditNode?: boolean;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  scheduler?: string;
  seed?: number;
  batchSize?: number;
  denoise?: number;
  /** Uploaded ComfyUI input filename (for img2img / inpaint / upscale / rembg / controlnet). */
  inputImageName?: string;
  /** Uploaded ComfyUI mask filename (for inpaint). */
  maskImageName?: string;
  /** Optional LoRA filename + strength. */
  loraName?: string;
  loraStrength?: number;
  /** Optional ControlNet model + guide image. */
  controlNetName?: string;
  controlNetImageName?: string;
  controlNetStrength?: number;
  /** Optional upscale model name (for upscale). */
  upscaleModel?: string;
  /** Optional background-removal node class_type detected from `/object_info`. */
  rembgNodeClass?: string;
  filenamePrefix?: string;
}

export interface VideoGenerationParams {
  prompt: string;
  negativePrompt?: string;
  checkpoint: string;
  /** Video engine family detected from ComfyUI `/object_info` or selected by user. */
  engine?: 'wan' | 'ltx' | 'animatediff' | 'svd';
  width?: number;
  height?: number;
  frames?: number;
  fps?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  scheduler?: string;
  seed?: number;
  /** Uploaded start keyframe image name (for img2vid). */
  inputImageName?: string;
  filenamePrefix?: string;
  /** True if ComfyUI VideoHelperSuite (`VHS_VideoCombine`) is installed; falls back to `SaveAnimatedWEBP`. */
  hasVhsVideoCombine?: boolean;
}

export interface DiscoveredWorkflowParam {
  nodeId: string;
  nodeTitle: string;
  classType: string;
  inputKey: string;
  valueType: 'string' | 'number' | 'boolean';
  currentValue: string | number | boolean;
  multiline?: boolean;
}

function clampInt(val: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

function clampFloat(val: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function resolveSeed(seed: number | undefined): number {
  if (typeof seed === 'number' && Number.isFinite(seed) && seed >= 0) {
    return Math.floor(seed);
  }
  return Math.floor(Math.random() * 2_147_483_647);
}

function sanitizePrefix(prefix: string | undefined, fallback: string): string {
  const cleaned = (prefix ?? fallback).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || fallback;
}

function isGgufFilename(name: string): boolean {
  return name.trim().toLowerCase().endsWith('.gguf');
}

interface AttachedModelRefs {
  modelRef: [string, number];
  clipRef: [string, number];
  vaeRef: [string, number];
  uses16ChannelLatent: boolean;
  architecture: ImageArchitecture;
}

/**
 * Attach either classic `CheckpointLoaderSimple` or modern split loaders
 * (`UNETLoader` / `UnetLoaderGGUF`, `CLIPLoader` / `DualCLIPLoader` / `CLIPLoaderGGUF`,
 * `VAELoader`, plus optional `ModelSamplingAuraFlow`).
 * Fails closed with actionable errors when required split-loader models or GGUF nodes are missing.
 */
function attachModelLoaders(
  graph: ComfyPromptGraph,
  params: ImageGenerationParams,
): AttachedModelRefs {
  const architecture: ImageArchitecture = params.architecture ?? 'checkpoint';
  if (architecture === 'checkpoint') {
    if (!params.checkpoint?.trim()) {
      throw new Error('Checkpoint model name is required for classic checkpoint workflow.');
    }
    graph['1'] = {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: params.checkpoint.trim() },
      _meta: { title: 'Load Checkpoint' },
    };
    return {
      modelRef: ['1', 0],
      clipRef: ['1', 1],
      vaeRef: ['1', 2],
      uses16ChannelLatent: false,
      architecture,
    };
  }

  const unetName = (params.unetName ?? '').trim();
  const clipName = (params.clipName ?? '').trim();
  const clipName2 = (params.clipName2 ?? '').trim();
  const vaeName = (params.vaeName ?? '').trim();

  if (!unetName) {
    throw new Error(`Diffusion UNET model is required for ${IMAGE_ARCHITECTURE_PRESETS[architecture].label}.`);
  }
  if (!clipName) {
    throw new Error(`Text Encoder (CLIP) model is required for ${IMAGE_ARCHITECTURE_PRESETS[architecture].label}.`);
  }
  if (!vaeName) {
    throw new Error(`VAE model is required for ${IMAGE_ARCHITECTURE_PRESETS[architecture].label}.`);
  }

  const unetIsGguf = isGgufFilename(unetName);
  if (unetIsGguf && params.hasGgufLoader === false) {
    throw new Error(
      `Selected GGUF model "${unetName}" requires ComfyUI-GGUF (UnetLoaderGGUF), which is not installed on this ComfyUI server. Install ComfyUI-GGUF (city96/ComfyUI-GGUF) or pick a .safetensors UNET.`,
    );
  }

  const clip1IsGguf = isGgufFilename(clipName);
  const clip2IsGguf = Boolean(clipName2 && isGgufFilename(clipName2));
  if ((clip1IsGguf || clip2IsGguf) && params.hasGgufClipLoader === false) {
    throw new Error(
      `Selected GGUF text encoder requires ComfyUI-GGUF (CLIPLoaderGGUF), which is not installed on this ComfyUI server. Install ComfyUI-GGUF or pick a .safetensors CLIP model.`,
    );
  }

  // Node 10: Diffusion UNET Loader
  if (unetIsGguf) {
    graph['10'] = {
      class_type: 'UnetLoaderGGUF',
      inputs: { unet_name: unetName },
      _meta: { title: 'Load GGUF Diffusion Model' },
    };
  } else {
    graph['10'] = {
      class_type: 'UNETLoader',
      inputs: {
        unet_name: unetName,
        weight_dtype: params.weightDtype || 'default',
      },
      _meta: { title: 'Load Diffusion Model (UNET)' },
    };
  }

  // Node 11: Text Encoder (CLIP / Qwen2.5-VL / Dual T5+CLIP-L)
  const clipType =
    architecture === 'qwen-image' || architecture === 'qwen-image-edit'
      ? 'qwen_image'
      : architecture === 'flux'
        ? 'flux'
        : 'sd3';

  if (clipName2 && (architecture === 'flux' || architecture === 'sd35')) {
    graph['11'] = {
      class_type: clip1IsGguf || clip2IsGguf ? 'DualCLIPLoaderGGUF' : 'DualCLIPLoader',
      inputs: {
        clip_name1: clipName,
        clip_name2: clipName2,
        type: clipType,
      },
      _meta: { title: 'Load Dual CLIP' },
    };
  } else {
    graph['11'] = {
      class_type: clip1IsGguf ? 'CLIPLoaderGGUF' : 'CLIPLoader',
      inputs: {
        clip_name: clipName,
        type: clipType,
      },
      _meta: { title: 'Load Text Encoder (CLIP)' },
    };
  }

  // Node 12: VAE Loader
  graph['12'] = {
    class_type: 'VAELoader',
    inputs: { vae_name: vaeName },
    _meta: { title: 'Load VAE' },
  };

  let modelRef: [string, number] = ['10', 0];

  // Node 13: Optional ModelSamplingAuraFlow shift for Qwen-Image / SD3.5
  if (
    (architecture === 'qwen-image' || architecture === 'qwen-image-edit' || architecture === 'sd35') &&
    params.hasAuraFlowShift !== false
  ) {
    const defaultShift = IMAGE_ARCHITECTURE_PRESETS[architecture].defaultShift ?? 3.1;
    graph['13'] = {
      class_type: 'ModelSamplingAuraFlow',
      inputs: {
        model: modelRef,
        shift: clampFloat(params.shift, 0.5, 10, defaultShift),
      },
      _meta: { title: 'AuraFlow Shift' },
    };
    modelRef = ['13', 0];
  }

  return {
    modelRef,
    clipRef: ['11', 0],
    vaeRef: ['12', 0],
    uses16ChannelLatent: true,
    architecture,
  };
}

/**
 * Helper to optionally splice a LoRA loader after the base model/CLIP loaders.
 */
function attachOptionalLora(
  graph: ComfyPromptGraph,
  modelRef: [string, number],
  clipRef: [string, number],
  loraName?: string,
  loraStrength?: number,
): { modelRef: [string, number]; clipRef: [string, number] } {
  if (!loraName || !loraName.trim()) return { modelRef, clipRef };
  const strength = clampFloat(loraStrength, -2, 2, 0.8);
  graph['15'] = {
    class_type: 'LoraLoader',
    inputs: {
      model: modelRef,
      clip: clipRef,
      lora_name: loraName.trim(),
      strength_model: strength,
      strength_clip: strength,
    },
    _meta: { title: 'LoRA Loader' },
  };
  return { modelRef: ['15', 0], clipRef: ['15', 1] };
}

/**
 * Helper to optionally splice FluxGuidance onto positive conditioning for Flux models.
 */
function attachOptionalFluxGuidance(
  graph: ComfyPromptGraph,
  positiveRef: [string, number],
  architecture: ImageArchitecture,
  guidance?: number,
  hasFluxGuidance?: boolean,
): [string, number] {
  if (architecture !== 'flux' || hasFluxGuidance === false) return positiveRef;
  graph['14'] = {
    class_type: 'FluxGuidance',
    inputs: {
      conditioning: positiveRef,
      guidance: clampFloat(guidance, 0.5, 20, 3.5),
    },
    _meta: { title: 'Flux Guidance' },
  };
  return ['14', 0];
}

/**
 * Helper to optionally splice a ControlNetApplyAdvanced node onto positive/negative conditioning.
 */
function attachOptionalControlNet(
  graph: ComfyPromptGraph,
  positiveRef: [string, number],
  negativeRef: [string, number],
  controlNetName?: string,
  controlNetImageName?: string,
  controlNetStrength?: number,
): { positiveRef: [string, number]; negativeRef: [string, number] } {
  if (!controlNetName?.trim() || !controlNetImageName?.trim()) {
    return { positiveRef, negativeRef };
  }
  graph['16'] = {
    class_type: 'ControlNetLoader',
    inputs: { control_net_name: controlNetName.trim() },
    _meta: { title: 'ControlNet Loader' },
  };
  graph['17'] = {
    class_type: 'LoadImage',
    inputs: { image: controlNetImageName.trim() },
    _meta: { title: 'ControlNet Guide Image' },
  };
  graph['18'] = {
    class_type: 'ControlNetApplyAdvanced',
    inputs: {
      positive: positiveRef,
      negative: negativeRef,
      control_net: ['16', 0],
      image: ['17', 0],
      strength: clampFloat(controlNetStrength, 0, 2, 0.75),
      start_percent: 0.0,
      end_percent: 1.0,
    },
    _meta: { title: 'Apply ControlNet' },
  };
  return { positiveRef: ['18', 0], negativeRef: ['18', 1] };
}

export function buildTxt2ImgWorkflow(params: ImageGenerationParams): ComfyPromptGraph {
  const arch: ImageArchitecture = params.architecture ?? 'checkpoint';
  const preset = IMAGE_ARCHITECTURE_PRESETS[arch];
  const width = clampInt(params.width, 256, 2048, 1024);
  const height = clampInt(params.height, 256, 2048, 1024);
  const steps = clampInt(params.steps, 1, 150, preset.defaultSteps);
  const cfg = clampFloat(params.cfg, 0.5, 30, preset.defaultCfg);
  const seed = resolveSeed(params.seed);
  const batchSize = clampInt(params.batchSize, 1, 8, 1);

  const graph: ComfyPromptGraph = {};
  const loaded = attachModelLoaders(graph, params);
  const { modelRef, clipRef } = attachOptionalLora(
    graph,
    loaded.modelRef,
    loaded.clipRef,
    params.loraName,
    params.loraStrength,
  );

  graph['2'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.prompt, clip: clipRef },
    _meta: { title: 'Positive Prompt' },
  };
  graph['3'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.negativePrompt ?? preset.defaultNegativePrompt, clip: clipRef },
    _meta: { title: 'Negative Prompt' },
  };

  const guidedPositive = attachOptionalFluxGuidance(
    graph,
    ['2', 0],
    arch,
    params.guidance,
    params.hasFluxGuidance,
  );

  const { positiveRef, negativeRef } = attachOptionalControlNet(
    graph,
    guidedPositive,
    ['3', 0],
    params.controlNetName,
    params.controlNetImageName,
    params.controlNetStrength,
  );

  graph['4'] = {
    class_type: loaded.uses16ChannelLatent ? 'EmptySD3LatentImage' : 'EmptyLatentImage',
    inputs: { width, height, batch_size: batchSize },
    _meta: { title: loaded.uses16ChannelLatent ? 'Empty 16ch Latent Image' : 'Empty Latent Image' },
  };
  graph['5'] = {
    class_type: 'KSampler',
    inputs: {
      seed,
      steps,
      cfg,
      sampler_name: params.sampler || preset.defaultSampler,
      scheduler: params.scheduler || preset.defaultScheduler,
      denoise: 1.0,
      model: modelRef,
      positive: positiveRef,
      negative: negativeRef,
      latent_image: ['4', 0],
    },
    _meta: { title: 'KSampler' },
  };
  graph['6'] = {
    class_type: 'VAEDecode',
    inputs: { samples: ['5', 0], vae: loaded.vaeRef },
    _meta: { title: 'VAE Decode' },
  };
  graph['7'] = {
    class_type: 'SaveImage',
    inputs: { filename_prefix: sanitizePrefix(params.filenamePrefix, 'vibe_img'), images: ['6', 0] },
    _meta: { title: 'Save Image' },
  };

  return graph;
}

export function buildImg2ImgWorkflow(params: ImageGenerationParams): ComfyPromptGraph {
  if (!params.inputImageName?.trim()) {
    throw new Error('inputImageName is required for img2img workflow');
  }
  const arch: ImageArchitecture = params.architecture ?? 'checkpoint';
  const preset = IMAGE_ARCHITECTURE_PRESETS[arch];
  const steps = clampInt(params.steps, 1, 150, preset.defaultSteps);
  const cfg = clampFloat(params.cfg, 0.5, 30, preset.defaultCfg);
  const denoise = clampFloat(params.denoise, 0.05, 1.0, arch === 'qwen-image-edit' ? 0.75 : 0.65);
  const seed = resolveSeed(params.seed);

  const graph: ComfyPromptGraph = {};
  const loaded = attachModelLoaders(graph, params);
  const { modelRef, clipRef } = attachOptionalLora(
    graph,
    loaded.modelRef,
    loaded.clipRef,
    params.loraName,
    params.loraStrength,
  );

  graph['4'] = {
    class_type: 'LoadImage',
    inputs: { image: params.inputImageName.trim() },
    _meta: { title: 'Source Image' },
  };
  graph['5'] = {
    class_type: 'VAEEncode',
    inputs: { pixels: ['4', 0], vae: loaded.vaeRef },
    _meta: { title: 'VAE Encode' },
  };

  if (arch === 'qwen-image-edit' && params.hasQwenImageEditNode) {
    graph['2'] = {
      class_type: 'TextEncodeQwenImageEdit',
      inputs: {
        prompt: params.prompt,
        clip: clipRef,
        vae: loaded.vaeRef,
        image: ['4', 0],
      },
      _meta: { title: 'Qwen Image Edit Prompt' },
    };
    graph['3'] = {
      class_type: 'TextEncodeQwenImageEdit',
      inputs: {
        prompt: params.negativePrompt ?? '',
        clip: clipRef,
        vae: loaded.vaeRef,
        image: ['4', 0],
      },
      _meta: { title: 'Qwen Image Edit Negative' },
    };
  } else {
    graph['2'] = {
      class_type: 'CLIPTextEncode',
      inputs: { text: params.prompt, clip: clipRef },
      _meta: { title: 'Positive Prompt' },
    };
    graph['3'] = {
      class_type: 'CLIPTextEncode',
      inputs: { text: params.negativePrompt ?? (arch === 'checkpoint' ? 'blurry, low quality, distorted' : preset.defaultNegativePrompt), clip: clipRef },
      _meta: { title: 'Negative Prompt' },
    };
  }

  const guidedPositive = attachOptionalFluxGuidance(
    graph,
    ['2', 0],
    arch,
    params.guidance,
    params.hasFluxGuidance,
  );

  const { positiveRef, negativeRef } = attachOptionalControlNet(
    graph,
    guidedPositive,
    ['3', 0],
    params.controlNetName,
    params.controlNetImageName,
    params.controlNetStrength,
  );
  graph['6'] = {
    class_type: 'KSampler',
    inputs: {
      seed,
      steps,
      cfg,
      sampler_name: params.sampler || preset.defaultSampler,
      scheduler: params.scheduler || preset.defaultScheduler,
      denoise,
      model: modelRef,
      positive: positiveRef,
      negative: negativeRef,
      latent_image: ['5', 0],
    },
    _meta: { title: 'KSampler' },
  };
  graph['7'] = {
    class_type: 'VAEDecode',
    inputs: { samples: ['6', 0], vae: loaded.vaeRef },
    _meta: { title: 'VAE Decode' },
  };
  graph['8'] = {
    class_type: 'SaveImage',
    inputs: { filename_prefix: sanitizePrefix(params.filenamePrefix, 'vibe_img2img'), images: ['7', 0] },
    _meta: { title: 'Save Image' },
  };

  return graph;
}

export function buildInpaintWorkflow(params: ImageGenerationParams): ComfyPromptGraph {
  if (!params.inputImageName?.trim()) {
    throw new Error('inputImageName is required for inpaint workflow');
  }
  const arch: ImageArchitecture = params.architecture ?? 'checkpoint';
  const preset = IMAGE_ARCHITECTURE_PRESETS[arch];
  const maskName = params.maskImageName?.trim() || params.inputImageName.trim();
  const steps = clampInt(params.steps, 1, 150, arch === 'checkpoint' ? 28 : preset.defaultSteps);
  const cfg = clampFloat(params.cfg, 0.5, 30, arch === 'checkpoint' ? 6.0 : preset.defaultCfg);
  const denoise = clampFloat(params.denoise, 0.1, 1.0, 0.85);
  const seed = resolveSeed(params.seed);

  const graph: ComfyPromptGraph = {};
  const loaded = attachModelLoaders(graph, params);
  const { modelRef, clipRef } = attachOptionalLora(
    graph,
    loaded.modelRef,
    loaded.clipRef,
    params.loraName,
    params.loraStrength,
  );

  graph['2'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.prompt, clip: clipRef },
    _meta: { title: 'Positive Prompt' },
  };
  graph['3'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.negativePrompt ?? (arch === 'checkpoint' ? 'blurry, artifacts, seam, distorted' : preset.defaultNegativePrompt), clip: clipRef },
    _meta: { title: 'Negative Prompt' },
  };
  const positiveRef = attachOptionalFluxGuidance(
    graph,
    ['2', 0],
    arch,
    params.guidance,
    params.hasFluxGuidance,
  );
  graph['4'] = {
    class_type: 'LoadImage',
    inputs: { image: params.inputImageName.trim() },
    _meta: { title: 'Source Image' },
  };
  graph['5'] = {
    class_type: 'LoadImageMask',
    inputs: { image: maskName, channel: 'alpha' },
    _meta: { title: 'Inpaint Mask' },
  };
  graph['6'] = {
    class_type: 'VAEEncodeForInpaint',
    inputs: { pixels: ['4', 0], vae: loaded.vaeRef, mask: ['5', 0], grow_mask_by: 6 },
    _meta: { title: 'VAE Encode (Inpaint)' },
  };
  graph['7'] = {
    class_type: 'KSampler',
    inputs: {
      seed,
      steps,
      cfg,
      sampler_name: params.sampler || preset.defaultSampler,
      scheduler: params.scheduler || preset.defaultScheduler,
      denoise,
      model: modelRef,
      positive: positiveRef,
      negative: ['3', 0],
      latent_image: ['6', 0],
    },
    _meta: { title: 'KSampler' },
  };
  graph['8'] = {
    class_type: 'VAEDecode',
    inputs: { samples: ['7', 0], vae: loaded.vaeRef },
    _meta: { title: 'VAE Decode' },
  };
  graph['9'] = {
    class_type: 'SaveImage',
    inputs: { filename_prefix: sanitizePrefix(params.filenamePrefix, 'vibe_inpaint'), images: ['8', 0] },
    _meta: { title: 'Save Image' },
  };

  return graph;
}

export function buildUpscaleWorkflow(params: Pick<ImageGenerationParams, 'inputImageName' | 'upscaleModel' | 'filenamePrefix'>): ComfyPromptGraph {
  if (!params.inputImageName?.trim()) {
    throw new Error('inputImageName is required for upscale workflow');
  }
  if (!params.upscaleModel?.trim()) {
    throw new Error('upscaleModel is required for upscale workflow');
  }
  return {
    '1': {
      class_type: 'UpscaleModelLoader',
      inputs: { model_name: params.upscaleModel.trim() },
      _meta: { title: 'Load Upscale Model' },
    },
    '2': {
      class_type: 'LoadImage',
      inputs: { image: params.inputImageName.trim() },
      _meta: { title: 'Source Image' },
    },
    '3': {
      class_type: 'ImageUpscaleWithModel',
      inputs: { upscale_model: ['1', 0], image: ['2', 0] },
      _meta: { title: 'Upscale Image' },
    },
    '4': {
      class_type: 'SaveImage',
      inputs: { filename_prefix: sanitizePrefix(params.filenamePrefix, 'vibe_upscale'), images: ['3', 0] },
      _meta: { title: 'Save Upscaled Image' },
    },
  };
}

export function buildRembgWorkflow(params: Pick<ImageGenerationParams, 'inputImageName' | 'rembgNodeClass' | 'filenamePrefix'>): ComfyPromptGraph {
  if (!params.inputImageName?.trim()) {
    throw new Error('inputImageName is required for background removal workflow');
  }
  const nodeClass = params.rembgNodeClass?.trim() || 'ImageRemoveBackground+';
  return {
    '1': {
      class_type: 'LoadImage',
      inputs: { image: params.inputImageName.trim() },
      _meta: { title: 'Source Image' },
    },
    '2': {
      class_type: nodeClass,
      inputs: { image: ['1', 0] },
      _meta: { title: 'Remove Background' },
    },
    '3': {
      class_type: 'SaveImage',
      inputs: { filename_prefix: sanitizePrefix(params.filenamePrefix, 'vibe_nobg'), images: ['2', 0] },
      _meta: { title: 'Save Transparent PNG' },
    },
  };
}

export function buildVideoWorkflow(params: VideoGenerationParams): ComfyPromptGraph {
  const width = clampInt(params.width, 256, 1280, 768);
  const height = clampInt(params.height, 256, 1280, 512);
  const frames = clampInt(params.frames, 8, 241, 49);
  const fps = clampInt(params.fps, 6, 60, 24);
  const steps = clampInt(params.steps, 1, 100, 25);
  const cfg = clampFloat(params.cfg, 1.0, 20.0, 5.0);
  const seed = resolveSeed(params.seed);
  const prefix = sanitizePrefix(params.filenamePrefix, 'vibe_vid');

  const saveNode = params.hasVhsVideoCombine
    ? {
        class_type: 'VHS_VideoCombine',
        inputs: {
          images: ['6', 0],
          frame_rate: fps,
          loop_count: 0,
          filename_prefix: prefix,
          format: 'video/h264-mp4',
          pingpong: false,
          save_output: true,
        },
        _meta: { title: 'Save MP4 Video' },
      }
    : {
        class_type: 'SaveAnimatedWEBP',
        inputs: {
          images: ['6', 0],
          filename_prefix: prefix,
          fps,
          lossless: false,
          quality: 85,
          method: 'default',
        },
        _meta: { title: 'Save Animated WEBP' },
      };

  // LTX-Video / Wan / generic Checkpoint video graph (uses EmptyLTXVLatentVideo / EmptyLatentImage)
  const isImg2Vid = Boolean(params.inputImageName?.trim());
  const engine = params.engine ?? 'ltx';

  const graph: ComfyPromptGraph = {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: params.checkpoint },
      _meta: { title: 'Load Video Checkpoint' },
    },
    '2': {
      class_type: 'CLIPTextEncode',
      inputs: { text: params.prompt, clip: ['1', 1] },
      _meta: { title: 'Positive Prompt' },
    },
    '3': {
      class_type: 'CLIPTextEncode',
      inputs: { text: params.negativePrompt ?? 'low quality, jitter, flicker, watermark, distorted', clip: ['1', 1] },
      _meta: { title: 'Negative Prompt' },
    },
  };

  if (engine === 'ltx') {
    if (isImg2Vid && params.inputImageName) {
      graph['10'] = {
        class_type: 'LoadImage',
        inputs: { image: params.inputImageName.trim() },
        _meta: { title: 'Start Keyframe' },
      };
      graph['4'] = {
        class_type: 'LTXVImgToVideo',
        inputs: {
          positive: ['2', 0],
          negative: ['3', 0],
          vae: ['1', 2],
          image: ['10', 0],
          width,
          height,
          length: frames,
          batch_size: 1,
          strength: 1.0,
        },
        _meta: { title: 'LTX Image-to-Video' },
      };
      graph['5'] = {
        class_type: 'KSampler',
        inputs: {
          seed,
          steps,
          cfg,
          sampler_name: params.sampler || 'euler',
          scheduler: params.scheduler || 'normal',
          denoise: 1.0,
          model: ['1', 0],
          positive: ['4', 0],
          negative: ['4', 1],
          latent_image: ['4', 2],
        },
        _meta: { title: 'KSampler' },
      };
    } else {
      graph['4'] = {
        class_type: 'EmptyLTXVLatentVideo',
        inputs: { width, height, length: frames, batch_size: 1 },
        _meta: { title: 'Empty LTX Video Latent' },
      };
      graph['5'] = {
        class_type: 'KSampler',
        inputs: {
          seed,
          steps,
          cfg,
          sampler_name: params.sampler || 'euler',
          scheduler: params.scheduler || 'normal',
          denoise: 1.0,
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['4', 0],
        },
        _meta: { title: 'KSampler' },
      };
    }
  } else if (engine === 'wan') {
    if (!/\bwan/i.test(params.checkpoint)) {
      throw new Error(
        `Wan built-in workflow requires a combined Wan checkpoint (CheckpointLoaderSimple). Selected "${params.checkpoint}" — pick a combined Wan checkpoint or import a custom split-loader workflow.`,
      );
    }
    if (isImg2Vid && params.inputImageName) {
      graph['10'] = {
        class_type: 'LoadImage',
        inputs: { image: params.inputImageName.trim() },
        _meta: { title: 'Start Keyframe' },
      };
      graph['4'] = {
        class_type: 'WanImageToVideo',
        inputs: {
          positive: ['2', 0],
          negative: ['3', 0],
          vae: ['1', 2],
          start_image: ['10', 0],
          width,
          height,
          length: frames,
          batch_size: 1,
        },
        _meta: { title: 'Wan Image-to-Video' },
      };
      graph['5'] = {
        class_type: 'KSampler',
        inputs: {
          seed,
          steps,
          cfg,
          sampler_name: params.sampler || 'uni_pc',
          scheduler: params.scheduler || 'simple',
          denoise: 1.0,
          model: ['1', 0],
          positive: ['4', 0],
          negative: ['4', 1],
          latent_image: ['4', 2],
        },
        _meta: { title: 'KSampler' },
      };
    } else {
      graph['4'] = {
        class_type: 'EmptyHunyuanLatentVideo',
        inputs: { width, height, length: frames, batch_size: 1 },
        _meta: { title: 'Empty Wan/Hunyuan Video Latent' },
      };
      graph['5'] = {
        class_type: 'KSampler',
        inputs: {
          seed,
          steps,
          cfg,
          sampler_name: params.sampler || 'uni_pc',
          scheduler: params.scheduler || 'simple',
          denoise: 1.0,
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['4', 0],
        },
        _meta: { title: 'KSampler' },
      };
    }
  } else {
    if (isImg2Vid) {
      throw new Error(
        `Image-to-video keyframe conditioning is not supported by the "${engine}" fallback engine; select LTX-Video or Wan, or run a custom workflow.`,
      );
    }
    // AnimateDiff / SVD / standard batched frame latent fallback (text-only)
    graph['4'] = {
      class_type: 'EmptyLatentImage',
      inputs: { width, height, batch_size: Math.min(frames, 32) },
      _meta: { title: 'Video Frame Latents' },
    };
    graph['5'] = {
      class_type: 'KSampler',
      inputs: {
        seed,
        steps,
        cfg,
        sampler_name: params.sampler || 'euler',
        scheduler: params.scheduler || 'normal',
        denoise: 1.0,
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
      },
      _meta: { title: 'KSampler' },
    };
  }

  graph['6'] = {
    class_type: 'VAEDecode',
    inputs: { samples: ['5', 0], vae: ['1', 2] },
    _meta: { title: 'VAE Decode' },
  };
  graph['7'] = saveNode;

  return graph;
}

const RESERVED_NODE_IDS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Validate an arbitrary ComfyUI API-format workflow JSON (`workflow_api.json`).
 * Rejects UI-format workflows (which have top-level `nodes: []` / `links: []` arrays)
 * with an actionable message telling the user to use ComfyUI's "Save (API Format)".
 */
export function validateCustomWorkflowJson(
  raw: unknown,
): { ok: true; graph: ComfyPromptGraph } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Workflow must be a JSON object in ComfyUI API format' };
  }
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.nodes) && Array.isArray(obj.links)) {
    return {
      ok: false,
      error: 'Detected ComfyUI UI workflow format. In ComfyUI, enable Dev Mode and click "Save (API Format)" to export workflow_api.json.',
    };
  }

  const entries = Object.entries(obj);
  if (entries.length === 0) {
    return { ok: false, error: 'Workflow graph contains no nodes' };
  }
  if (entries.length > 500) {
    return { ok: false, error: 'Workflow graph exceeds maximum allowed 500 nodes' };
  }

  const graph: ComfyPromptGraph = Object.create(null) as ComfyPromptGraph;
  for (const [nodeId, nodeVal] of entries) {
    if (RESERVED_NODE_IDS.has(nodeId)) {
      return { ok: false, error: `Invalid reserved node ID "${nodeId}" in workflow graph` };
    }
    if (!nodeVal || typeof nodeVal !== 'object' || Array.isArray(nodeVal)) {
      return { ok: false, error: `Invalid node definition at key "${nodeId}"` };
    }
    const node = nodeVal as Record<string, unknown>;
    if (typeof node.class_type !== 'string' || !node.class_type.trim()) {
      return { ok: false, error: `Node "${nodeId}" is missing a valid class_type` };
    }
    if (!node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) {
      return { ok: false, error: `Node "${nodeId}" is missing an inputs object` };
    }
    const metaTitle =
      node._meta && typeof node._meta === 'object' && typeof (node._meta as { title?: unknown }).title === 'string'
        ? (node._meta as { title: string }).title
        : undefined;
    graph[nodeId] = {
      class_type: node.class_type.trim(),
      inputs: { ...(node.inputs as Record<string, unknown>) },
      ...(metaTitle !== undefined ? { _meta: { title: metaTitle } } : {}),
    };
  }

  return { ok: true, graph };
}

const EDITABLE_INPUT_KEYS = new Set([
  'text',
  'prompt',
  'seed',
  'noise_seed',
  'steps',
  'cfg',
  'denoise',
  'width',
  'height',
  'length',
  'batch_size',
  'frame_rate',
  'fps',
  'ckpt_name',
  'unet_name',
  'lora_name',
  'strength_model',
  'image',
  'filename_prefix',
]);

/**
 * Auto-discover user-editable primitive inputs in any imported ComfyUI API graph.
 */
export function inspectCustomWorkflow(graph: ComfyPromptGraph): DiscoveredWorkflowParam[] {
  const params: DiscoveredWorkflowParam[] = [];
  for (const [nodeId, node] of Object.entries(graph)) {
    const rawTitle = node._meta?.title;
    const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : node.class_type;
    for (const [key, val] of Object.entries(node.inputs)) {
      if (Array.isArray(val)) continue; // linked node output `[nodeId, slot]`
      if (!EDITABLE_INPUT_KEYS.has(key)) continue;
      if (typeof val === 'string') {
        params.push({
          nodeId,
          nodeTitle: title,
          classType: node.class_type,
          inputKey: key,
          valueType: 'string',
          currentValue: val,
          multiline: key === 'text' || key === 'prompt',
        });
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        params.push({
          nodeId,
          nodeTitle: title,
          classType: node.class_type,
          inputKey: key,
          valueType: 'number',
          currentValue: val,
        });
      } else if (typeof val === 'boolean') {
        params.push({
          nodeId,
          nodeTitle: title,
          classType: node.class_type,
          inputKey: key,
          valueType: 'boolean',
          currentValue: val,
        });
      }
    }
  }
  return params;
}

/**
 * Apply parameter overrides (`{ "nodeId.inputKey": value }`) onto a cloned graph.
 */
export function applyCustomWorkflowParams(
  graph: ComfyPromptGraph,
  overrides: Record<string, string | number | boolean>,
): ComfyPromptGraph {
  const cloned: ComfyPromptGraph = Object.assign(
    Object.create(null) as ComfyPromptGraph,
    JSON.parse(JSON.stringify(graph)) as ComfyPromptGraph,
  );
  for (const [compoundKey, val] of Object.entries(overrides)) {
    const dot = compoundKey.lastIndexOf('.');
    if (dot <= 0) continue;
    const nodeId = compoundKey.slice(0, dot);
    const inputKey = compoundKey.slice(dot + 1);
    if (RESERVED_NODE_IDS.has(nodeId) || RESERVED_NODE_IDS.has(inputKey)) continue;
    const node = cloned[nodeId];
    if (!node || !node.inputs || !Object.prototype.hasOwnProperty.call(node.inputs, inputKey)) continue;
    if (Array.isArray(node.inputs[inputKey])) continue; // never clobber graph wiring links
    node.inputs[inputKey] = val;
  }
  return cloned;
}
