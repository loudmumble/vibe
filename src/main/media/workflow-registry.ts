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

export interface ImageGenerationParams {
  prompt: string;
  negativePrompt?: string;
  checkpoint: string;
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

/**
 * Helper to optionally splice a LoRA loader after CheckpointLoaderSimple.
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
  const width = clampInt(params.width, 256, 2048, 1024);
  const height = clampInt(params.height, 256, 2048, 1024);
  const steps = clampInt(params.steps, 1, 150, 24);
  const cfg = clampFloat(params.cfg, 0.5, 30, 5.5);
  const seed = resolveSeed(params.seed);
  const batchSize = clampInt(params.batchSize, 1, 8, 1);

  const graph: ComfyPromptGraph = {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: params.checkpoint },
      _meta: { title: 'Load Checkpoint' },
    },
  };

  const { modelRef, clipRef } = attachOptionalLora(graph, ['1', 0], ['1', 1], params.loraName, params.loraStrength);

  graph['2'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.prompt, clip: clipRef },
    _meta: { title: 'Positive Prompt' },
  };
  graph['3'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.negativePrompt ?? 'blurry, low quality, distorted, watermark', clip: clipRef },
    _meta: { title: 'Negative Prompt' },
  };

  const { positiveRef, negativeRef } = attachOptionalControlNet(
    graph,
    ['2', 0],
    ['3', 0],
    params.controlNetName,
    params.controlNetImageName,
    params.controlNetStrength,
  );

  graph['4'] = {
    class_type: 'EmptyLatentImage',
    inputs: { width, height, batch_size: batchSize },
    _meta: { title: 'Empty Latent Image' },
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
      model: modelRef,
      positive: positiveRef,
      negative: negativeRef,
      latent_image: ['4', 0],
    },
    _meta: { title: 'KSampler' },
  };
  graph['6'] = {
    class_type: 'VAEDecode',
    inputs: { samples: ['5', 0], vae: ['1', 2] },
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
  const steps = clampInt(params.steps, 1, 150, 24);
  const cfg = clampFloat(params.cfg, 0.5, 30, 5.5);
  const denoise = clampFloat(params.denoise, 0.05, 1.0, 0.65);
  const seed = resolveSeed(params.seed);

  const graph: ComfyPromptGraph = {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: params.checkpoint },
      _meta: { title: 'Load Checkpoint' },
    },
  };

  const { modelRef, clipRef } = attachOptionalLora(graph, ['1', 0], ['1', 1], params.loraName, params.loraStrength);

  graph['2'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.prompt, clip: clipRef },
    _meta: { title: 'Positive Prompt' },
  };
  graph['3'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.negativePrompt ?? 'blurry, low quality, distorted', clip: clipRef },
    _meta: { title: 'Negative Prompt' },
  };
  graph['4'] = {
    class_type: 'LoadImage',
    inputs: { image: params.inputImageName.trim() },
    _meta: { title: 'Source Image' },
  };
  graph['5'] = {
    class_type: 'VAEEncode',
    inputs: { pixels: ['4', 0], vae: ['1', 2] },
    _meta: { title: 'VAE Encode' },
  };
  const { positiveRef, negativeRef } = attachOptionalControlNet(
    graph,
    ['2', 0],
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
      sampler_name: params.sampler || 'euler',
      scheduler: params.scheduler || 'normal',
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
    inputs: { samples: ['6', 0], vae: ['1', 2] },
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
  const maskName = params.maskImageName?.trim() || params.inputImageName.trim();
  const steps = clampInt(params.steps, 1, 150, 28);
  const cfg = clampFloat(params.cfg, 0.5, 30, 6.0);
  const denoise = clampFloat(params.denoise, 0.1, 1.0, 0.85);
  const seed = resolveSeed(params.seed);

  const graph: ComfyPromptGraph = {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: params.checkpoint },
      _meta: { title: 'Load Checkpoint' },
    },
  };

  const { modelRef, clipRef } = attachOptionalLora(graph, ['1', 0], ['1', 1], params.loraName, params.loraStrength);

  graph['2'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.prompt, clip: clipRef },
    _meta: { title: 'Positive Prompt' },
  };
  graph['3'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: params.negativePrompt ?? 'blurry, artifacts, seam, distorted', clip: clipRef },
    _meta: { title: 'Negative Prompt' },
  };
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
    inputs: { pixels: ['4', 0], vae: ['1', 2], mask: ['5', 0], grow_mask_by: 6 },
    _meta: { title: 'VAE Encode (Inpaint)' },
  };
  graph['7'] = {
    class_type: 'KSampler',
    inputs: {
      seed,
      steps,
      cfg,
      sampler_name: params.sampler || 'euler',
      scheduler: params.scheduler || 'normal',
      denoise,
      model: modelRef,
      positive: ['2', 0],
      negative: ['3', 0],
      latent_image: ['6', 0],
    },
    _meta: { title: 'KSampler' },
  };
  graph['8'] = {
    class_type: 'VAEDecode',
    inputs: { samples: ['7', 0], vae: ['1', 2] },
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
