/**
 * media-tools.ts — Orchestrator Agent tools for ComfyUI Image/Video generation
 * and deterministic FFmpeg media editing inside the active workspace.
 *
 * Security invariants:
 *  - Every input and output path is constrained inside `ctx.cwd` via `path-jail.ts`.
 *  - Host FFmpeg tools fail closed when Tool Runner mode is `'required'`.
 *  - Write/generation tools are registered as risky in `permission-store.ts` and
 *    `permissions.ts` so interactive approval applies.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ToolDefinition } from '../types';
import { comfyUIClient } from '../../media/comfyui-client';
import { loadComfyUIConfig, sanitizeRelativeOutputDir } from '../../media/comfyui-config';
import {
  applyCustomWorkflowParams,
  buildImg2ImgWorkflow,
  buildRembgWorkflow,
  buildTxt2ImgWorkflow,
  buildUpscaleWorkflow,
  buildVideoWorkflow,
  pickSplitLoaderDefaults,
  validateCustomWorkflowJson,
  type ImageArchitecture,
} from '../../media/workflow-registry';
import {
  concatVideos,
  editImageBasic,
  extractVideoFrame,
  probeMedia,
  transformVideo,
  trimVideo,
} from '../../media/ffmpeg-service';
import { isPathAllowed, pathDeniedMessage, realpathOfTarget } from './path-jail';
import { permissionStore } from '../permission-store';

/**
 * Fail-closed desktop-origin run registry for local ComfyUI on-demand auto-start.
 * Only desktop-origin `orchestrator:prompt` and `orchestrator:chat-once` runs
 * (never remote HTTP RPC runs) are granted permission to launch a desktop-owned
 * ComfyUI host process. Keyed by both AbortSignal and run requestId (`ctx.messageId`).
 */
const desktopMediaAutoStartSignals = new WeakSet<AbortSignal>();
const desktopMediaAutoStartRequestIds = new Set<string>();

export function beginDesktopMediaAutoStart(signal: AbortSignal, requestId?: string): void {
  if (signal) desktopMediaAutoStartSignals.add(signal);
  if (requestId) desktopMediaAutoStartRequestIds.add(requestId);
}

export function endDesktopMediaAutoStart(signal: AbortSignal, requestId?: string): void {
  if (signal) desktopMediaAutoStartSignals.delete(signal);
  if (requestId) desktopMediaAutoStartRequestIds.delete(requestId);
}

export function isDesktopMediaAutoStartAllowed(signal: AbortSignal | undefined, requestId?: string): boolean {
  if (signal && desktopMediaAutoStartSignals.has(signal)) return true;
  if (requestId && desktopMediaAutoStartRequestIds.has(requestId)) return true;
  return false;
}

function isInsideCanonicalWorkspace(targetAbs: string, cwd: string): boolean {
  const realRoot = realpathOfTarget(path.resolve(cwd));
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  const realTarget = realpathOfTarget(targetAbs);
  return realTarget === realRoot || realTarget.startsWith(prefix);
}

function requireRunnerCompatibleForLocalExec(toolName: string): string | null {
  if (permissionStore.getRunnerMode() === 'required') {
    return `${toolName} cannot run local FFmpeg directly while Tool Runner mode is "required". Switch Tool Runner mode to "auto" or "off" in Settings → Security to permit local FFmpeg execution.`;
  }
  return null;
}

const VALID_IMAGE_ARCHITECTURES = new Set<ImageArchitecture>([
  'checkpoint',
  'qwen-image',
  'qwen-image-edit',
  'flux',
  'sd35',
]);

export const comfyuiListModelsTool: ToolDefinition = {
  id: 'comfyui_list_models',
  description:
    'Check ComfyUI Media Studio server health/VRAM and list installed checkpoints, split-loader UNETs (safetensors & GGUF), CLIP/text encoders, VAEs, LoRAs, ControlNets, upscalers, and detected Qwen-Image/Flux/SD3.5/video/background-removal capabilities.',
  parameters: [],
  async execute(_args, _ctx) {
    const health = await comfyUIClient.health();
    if (!health.online) {
      return {
        success: false,
        output: `ComfyUI server (${health.baseUrl || 'unconfigured'}) is offline: ${health.error || 'unreachable'}. Ask the user to start ComfyUI or connect a Colab GPU in the Media tab.`,
      };
    }
    const inv = await comfyUIClient.getInventory();
    return {
      success: true,
      output: JSON.stringify(
        {
          online: true,
          baseUrl: health.baseUrl,
          gpuName: health.gpuName,
          vramFreeGB: health.vramFreeBytes ? Number((health.vramFreeBytes / 1024 ** 3).toFixed(2)) : undefined,
          vramTotalGB: health.vramTotalBytes ? Number((health.vramTotalBytes / 1024 ** 3).toFixed(2)) : undefined,
          checkpoints: inv.checkpoints,
          unets: inv.unets,
          ggufUnets: inv.ggufUnets,
          clips: inv.clips,
          ggufClips: inv.ggufClips,
          vaes: inv.vaes,
          loras: inv.loras,
          upscalers: inv.upscalers,
          controlnets: inv.controlnets,
          imageArchitectures: {
            qwenImage: inv.hasQwenImageSupport,
            qwenImageEdit: inv.hasQwenImageEdit,
            flux: inv.hasFluxSupport,
            sd35: inv.hasSd35Support,
            ggufLoader: inv.hasGgufLoader,
            ggufClipLoader: inv.hasGgufClipLoader,
            dualClipLoader: inv.hasDualClipLoader,
          },
          videoSupport: {
            ltx: inv.hasLtxVideo,
            wan: inv.hasWanVideo,
            animatediff: inv.hasAnimateDiff,
            vhsMp4: inv.hasVhsVideoCombine,
          },
          rembgNodeClass: inv.rembgNodeClass,
        },
        null,
        2,
      ),
    };
  },
};

export const comfyuiGenerateImageTool: ToolDefinition = {
  id: 'comfyui_generate_image',
  description:
    'Generate or edit an image using the configured ComfyUI server (modes: txt2img, img2img, upscale, rembg; architectures: checkpoint, qwen-image, qwen-image-edit, flux, sd35) and save the resulting image(s) inside the active workspace.',
  parameters: [
    { name: 'mode', type: 'string', description: 'Operation mode: "txt2img" (default), "img2img", "upscale", or "rembg"', required: false, default: 'txt2img' },
    { name: 'architecture', type: 'string', description: 'Model pipeline: "checkpoint" (default SDXL/SD1.5), "qwen-image", "qwen-image-edit", "flux", or "sd35"', required: false, default: 'checkpoint' },
    { name: 'prompt', type: 'string', description: 'Positive text prompt describing the image', required: false },
    { name: 'negativePrompt', type: 'string', description: 'Optional negative prompt', required: false },
    { name: 'checkpoint', type: 'string', description: 'Checkpoint filename for "checkpoint" architecture (auto-picks first if omitted)', required: false },
    { name: 'unet', type: 'string', description: 'Diffusion UNET (.safetensors or .gguf) for split-loader architectures (auto-picks matching model if omitted)', required: false },
    { name: 'clip', type: 'string', description: 'Primary text encoder (CLIP / Qwen2.5-VL / T5-XXL) for split-loader architectures', required: false },
    { name: 'clip2', type: 'string', description: 'Optional secondary CLIP encoder (e.g. clip_l.safetensors) for Flux / SD3.5 DualCLIPLoader', required: false },
    { name: 'vae', type: 'string', description: 'VAE filename (e.g. qwen_image_vae.safetensors, ae.safetensors) for split-loader architectures', required: false },
    { name: 'guidance', type: 'number', description: 'FluxGuidance scale for Flux (default 3.5)', required: false },
    { name: 'shift', type: 'number', description: 'ModelSamplingAuraFlow shift for Qwen-Image/SD3.5 (default 3.1 / 3.0)', required: false },
    { name: 'sourceImagePath', type: 'string', description: 'Workspace-relative source image path (required for img2img, qwen-image-edit, upscale, rembg)', required: false },
    { name: 'width', type: 'number', description: 'Output width in pixels (256-2048, default 1024)', required: false, default: 1024 },
    { name: 'height', type: 'number', description: 'Output height in pixels (256-2048, default 1024)', required: false, default: 1024 },
    { name: 'steps', type: 'number', description: 'Sampling steps (uses architecture default if omitted)', required: false },
    { name: 'cfg', type: 'number', description: 'CFG guidance scale (uses architecture default if omitted)', required: false },
    { name: 'denoise', type: 'number', description: 'Denoise strength for img2img (0.05-1.0, default 0.65)', required: false, default: 0.65 },
    { name: 'seed', type: 'number', description: 'Optional fixed integer seed', required: false },
    { name: 'upscaleModel', type: 'string', description: 'Upscaler model filename for upscale mode', required: false },
    { name: 'outputDir', type: 'string', description: 'Workspace-relative output directory (default: configured .vibe/media)', required: false },
    { name: 'filenamePrefix', type: 'string', description: 'Optional output filename prefix', required: false },
  ],
  async execute(args, ctx) {
    const rawArch = typeof args.architecture === 'string' ? args.architecture.trim().toLowerCase() : 'checkpoint';
    if (!VALID_IMAGE_ARCHITECTURES.has(rawArch as ImageArchitecture)) {
      return {
        success: false,
        output: `Unsupported image architecture "${rawArch}". Use one of: checkpoint, qwen-image, qwen-image-edit, flux, sd35.`,
      };
    }
    const architecture = rawArch as ImageArchitecture;
    const mode = typeof args.mode === 'string'
      ? args.mode
      : (architecture === 'qwen-image-edit' ? 'img2img' : 'txt2img');
    const allowAutoStart = isDesktopMediaAutoStartAllowed(ctx.abort, ctx.messageId);
    const outputDir = sanitizeRelativeOutputDir(
      typeof args.outputDir === 'string' ? args.outputDir : loadComfyUIConfig().outputDir,
    );
    const outAbs = path.resolve(ctx.cwd, outputDir);
    if (!isPathAllowed(outAbs, { cwd: ctx.cwd }, 'write')) {
      return { success: false, output: pathDeniedMessage(outputDir, { cwd: ctx.cwd }, 'directory') };
    }

    await comfyUIClient.ensureLocalComfyReady({ signal: ctx.abort, allowAutoStart });
    const inv = await comfyUIClient.getInventory();
    const checkpoint =
      (typeof args.checkpoint === 'string' && args.checkpoint.trim()) || inv.checkpoints[0] || '';
    const splitDefaults = pickSplitLoaderDefaults(architecture, inv);
    const unetName = (typeof args.unet === 'string' && args.unet.trim()) || splitDefaults.unetName;
    const clipName = (typeof args.clip === 'string' && args.clip.trim()) || splitDefaults.clipName;
    const clipName2 = (typeof args.clip2 === 'string' && args.clip2.trim()) || splitDefaults.clipName2;
    const vaeName = (typeof args.vae === 'string' && args.vae.trim()) || splitDefaults.vaeName;

    let uploadedName: string | undefined;
    if (typeof args.sourceImagePath === 'string' && args.sourceImagePath.trim()) {
      const srcAbs = path.resolve(ctx.cwd, args.sourceImagePath.trim());
      if (!isPathAllowed(srcAbs, { cwd: ctx.cwd }, 'read') || !isInsideCanonicalWorkspace(srcAbs, ctx.cwd)) {
        return { success: false, output: pathDeniedMessage(args.sourceImagePath, { cwd: ctx.cwd }, 'path') };
      }
      const up = await comfyUIClient.uploadWorkspaceImage(srcAbs, ctx.cwd, undefined, {
        allowAutoStart,
        signal: ctx.abort,
      });
      uploadedName = up.name;
    }

    const commonModelParams = {
      checkpoint,
      architecture,
      unetName: architecture !== 'checkpoint' ? unetName : undefined,
      clipName: architecture !== 'checkpoint' ? clipName : undefined,
      clipName2: architecture !== 'checkpoint' && clipName2 ? clipName2 : undefined,
      vaeName: architecture !== 'checkpoint' ? vaeName : undefined,
      guidance: typeof args.guidance === 'number' ? args.guidance : undefined,
      shift: typeof args.shift === 'number' ? args.shift : undefined,
      hasGgufLoader: inv.hasGgufLoader,
      hasGgufClipLoader: inv.hasGgufClipLoader,
      hasFluxGuidance: inv.hasFluxGuidance,
      hasAuraFlowShift: inv.hasAuraFlowShift,
      hasQwenImageEditNode: inv.hasQwenImageEdit,
    };

    let graph;
    try {
      if (mode === 'txt2img') {
        if (architecture === 'checkpoint' && !checkpoint) {
          return { success: false, output: 'No ComfyUI checkpoint installed or specified.' };
        }
        graph = buildTxt2ImgWorkflow({
          ...commonModelParams,
          prompt: String(args.prompt ?? ''),
          negativePrompt: typeof args.negativePrompt === 'string' ? args.negativePrompt : undefined,
          width: typeof args.width === 'number' ? args.width : undefined,
          height: typeof args.height === 'number' ? args.height : undefined,
          steps: typeof args.steps === 'number' ? args.steps : undefined,
          cfg: typeof args.cfg === 'number' ? args.cfg : undefined,
          seed: typeof args.seed === 'number' ? args.seed : undefined,
          filenamePrefix: typeof args.filenamePrefix === 'string' ? args.filenamePrefix : undefined,
        });
      } else if (mode === 'img2img') {
        if (architecture === 'checkpoint' && !checkpoint) {
          return { success: false, output: 'No ComfyUI checkpoint installed or specified.' };
        }
        if (!uploadedName) return { success: false, output: 'sourceImagePath is required for img2img mode.' };
        graph = buildImg2ImgWorkflow({
          ...commonModelParams,
          prompt: String(args.prompt ?? ''),
          negativePrompt: typeof args.negativePrompt === 'string' ? args.negativePrompt : undefined,
          inputImageName: uploadedName,
          steps: typeof args.steps === 'number' ? args.steps : undefined,
          cfg: typeof args.cfg === 'number' ? args.cfg : undefined,
          denoise: typeof args.denoise === 'number' ? args.denoise : undefined,
          seed: typeof args.seed === 'number' ? args.seed : undefined,
          filenamePrefix: typeof args.filenamePrefix === 'string' ? args.filenamePrefix : undefined,
        });
      } else if (mode === 'upscale') {
        const upscaleModel =
          (typeof args.upscaleModel === 'string' && args.upscaleModel.trim()) || inv.upscalers[0] || '';
        if (!uploadedName) return { success: false, output: 'sourceImagePath is required for upscale mode.' };
        if (!upscaleModel) return { success: false, output: 'No ComfyUI upscale model installed or specified.' };
        graph = buildUpscaleWorkflow({
          inputImageName: uploadedName,
          upscaleModel,
          filenamePrefix: typeof args.filenamePrefix === 'string' ? args.filenamePrefix : undefined,
        });
      } else if (mode === 'rembg') {
        if (!uploadedName) return { success: false, output: 'sourceImagePath is required for rembg mode.' };
        if (!inv.rembgNodeClass) {
          return { success: false, output: 'No background-removal node (RMBG/BiRefNet) detected on ComfyUI.' };
        }
        graph = buildRembgWorkflow({
          inputImageName: uploadedName,
          rembgNodeClass: inv.rembgNodeClass,
          filenamePrefix: typeof args.filenamePrefix === 'string' ? args.filenamePrefix : undefined,
        });
      } else {
        return { success: false, output: `Unsupported image mode: ${mode}` };
      }
    } catch (buildErr: unknown) {
      return { success: false, output: buildErr instanceof Error ? buildErr.message : String(buildErr) };
    }

    const res = await comfyUIClient.runWorkflow(graph, {
      workspaceRoot: ctx.cwd,
      outputSubdir: outputDir,
      label: `Agent ComfyUI ${mode}${architecture !== 'checkpoint' ? ` (${architecture})` : ''}`,
      signal: ctx.abort,
      allowAutoStart,
    });
    if (!res.ok) return { success: false, output: res.error };
    return {
      success: true,
      output: JSON.stringify({ promptId: res.promptId, outputs: res.outputs }, null, 2),
    };
  },
};

export const comfyuiGenerateVideoTool: ToolDefinition = {
  id: 'comfyui_generate_video',
  description:
    'Generate a video clip (text-to-video or image-to-video) via ComfyUI (LTX-Video, Wan 2.1/2.2, or AnimateDiff) and save it inside the workspace.',
  parameters: [
    { name: 'prompt', type: 'string', description: 'Prompt describing scene and motion', required: true },
    { name: 'negativePrompt', type: 'string', description: 'Optional negative prompt', required: false },
    { name: 'checkpoint', type: 'string', description: 'Video checkpoint filename (auto-picks first if omitted)', required: false },
    { name: 'engine', type: 'string', description: 'Video engine family: "ltx", "wan", or "animatediff"', required: false },
    { name: 'sourceImagePath', type: 'string', description: 'Optional workspace image path for image-to-video start keyframe', required: false },
    { name: 'width', type: 'number', description: 'Video width (256-1280, default 768)', required: false, default: 768 },
    { name: 'height', type: 'number', description: 'Video height (256-1280, default 512)', required: false, default: 512 },
    { name: 'frames', type: 'number', description: 'Number of frames (8-241, default 49)', required: false, default: 49 },
    { name: 'fps', type: 'number', description: 'Frames per second (6-60, default 24)', required: false, default: 24 },
    { name: 'steps', type: 'number', description: 'Sampling steps (default 25)', required: false, default: 25 },
    { name: 'outputDir', type: 'string', description: 'Workspace-relative output directory', required: false },
  ],
  async execute(args, ctx) {
    const allowAutoStart = isDesktopMediaAutoStartAllowed(ctx.abort, ctx.messageId);
    const outputDir = sanitizeRelativeOutputDir(
      typeof args.outputDir === 'string' ? args.outputDir : loadComfyUIConfig().outputDir,
    );
    const outAbs = path.resolve(ctx.cwd, outputDir);
    if (!isPathAllowed(outAbs, { cwd: ctx.cwd }, 'write')) {
      return { success: false, output: pathDeniedMessage(outputDir, { cwd: ctx.cwd }, 'directory') };
    }

    await comfyUIClient.ensureLocalComfyReady({ signal: ctx.abort, allowAutoStart });
    const inv = await comfyUIClient.getInventory();
    const checkpoint =
      (typeof args.checkpoint === 'string' && args.checkpoint.trim()) || inv.checkpoints[0] || '';
    if (!checkpoint) return { success: false, output: 'No ComfyUI video checkpoint installed or specified.' };

    let uploadedName: string | undefined;
    if (typeof args.sourceImagePath === 'string' && args.sourceImagePath.trim()) {
      const srcAbs = path.resolve(ctx.cwd, args.sourceImagePath.trim());
      if (!isPathAllowed(srcAbs, { cwd: ctx.cwd }, 'read') || !isInsideCanonicalWorkspace(srcAbs, ctx.cwd)) {
        return { success: false, output: pathDeniedMessage(args.sourceImagePath, { cwd: ctx.cwd }, 'path') };
      }
      const up = await comfyUIClient.uploadWorkspaceImage(srcAbs, ctx.cwd, undefined, {
        allowAutoStart,
        signal: ctx.abort,
      });
      uploadedName = up.name;
    }

    const engine =
      args.engine === 'ltx' || args.engine === 'wan' || args.engine === 'animatediff'
        ? args.engine
        : inv.hasWanVideo
          ? 'wan'
          : inv.hasLtxVideo
            ? 'ltx'
            : 'animatediff';

    const graph = buildVideoWorkflow({
      prompt: String(args.prompt ?? ''),
      negativePrompt: typeof args.negativePrompt === 'string' ? args.negativePrompt : undefined,
      checkpoint,
      engine,
      width: typeof args.width === 'number' ? args.width : undefined,
      height: typeof args.height === 'number' ? args.height : undefined,
      frames: typeof args.frames === 'number' ? args.frames : undefined,
      fps: typeof args.fps === 'number' ? args.fps : undefined,
      steps: typeof args.steps === 'number' ? args.steps : undefined,
      inputImageName: uploadedName,
      hasVhsVideoCombine: inv.hasVhsVideoCombine,
    });

    const res = await comfyUIClient.runWorkflow(graph, {
      workspaceRoot: ctx.cwd,
      outputSubdir: outputDir,
      label: uploadedName ? 'Agent ComfyUI Img2Vid' : 'Agent ComfyUI Txt2Vid',
      signal: ctx.abort,
      allowAutoStart,
    });
    if (!res.ok) return { success: false, output: res.error };
    return {
      success: true,
      output: JSON.stringify({ promptId: res.promptId, outputs: res.outputs }, null, 2),
    };
  },
};

export const comfyuiRunWorkflowTool: ToolDefinition = {
  id: 'comfyui_run_workflow',
  description:
    'Run a ComfyUI API-format workflow (`workflow_api.json`) from a workspace file with optional `nodeId.inputKey` parameter overrides.',
  parameters: [
    { name: 'workflowPath', type: 'string', description: 'Workspace-relative path to a ComfyUI workflow_api.json file', required: true },
    { name: 'overrides', type: 'string', description: 'Optional JSON object string mapping "nodeId.inputKey" -> primitive value overrides', required: false },
    { name: 'outputDir', type: 'string', description: 'Workspace-relative output directory', required: false },
  ],
  async execute(args, ctx) {
    const allowAutoStart = isDesktopMediaAutoStartAllowed(ctx.abort, ctx.messageId);
    const wfPathRaw = typeof args.workflowPath === 'string' ? args.workflowPath.trim() : '';
    if (!wfPathRaw) return { success: false, output: 'workflowPath is required' };
    const wfAbs = path.resolve(ctx.cwd, wfPathRaw);
    if (!isPathAllowed(wfAbs, { cwd: ctx.cwd }, 'read') || !isInsideCanonicalWorkspace(wfAbs, ctx.cwd)) {
      return { success: false, output: pathDeniedMessage(wfPathRaw, { cwd: ctx.cwd }, 'path') };
    }
    const raw = JSON.parse(fs.readFileSync(wfAbs, 'utf8')) as unknown;
    const valid = validateCustomWorkflowJson(raw);
    if (!valid.ok) return { success: false, output: valid.error };

    let parsedOverrides: Record<string, string | number | boolean> | undefined;
    if (args.overrides !== undefined && args.overrides !== null && args.overrides !== '') {
      if (typeof args.overrides === 'string') {
        const trimmed = args.overrides.trim();
        if (trimmed) {
          let obj: unknown;
          try {
            obj = JSON.parse(trimmed) as unknown;
          } catch {
            return { success: false, output: 'overrides must be a valid JSON object string' };
          }
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            return { success: false, output: 'overrides must be a non-array JSON object' };
          }
          parsedOverrides = obj as Record<string, string | number | boolean>;
        }
      } else if (typeof args.overrides === 'object' && !Array.isArray(args.overrides)) {
        parsedOverrides = args.overrides as Record<string, string | number | boolean>;
      } else {
        return { success: false, output: 'overrides must be a non-array JSON object' };
      }
    }
    const graph = parsedOverrides ? applyCustomWorkflowParams(valid.graph, parsedOverrides) : valid.graph;

    const outputDir = sanitizeRelativeOutputDir(
      typeof args.outputDir === 'string' ? args.outputDir : loadComfyUIConfig().outputDir,
    );
    const res = await comfyUIClient.runWorkflow(graph, {
      workspaceRoot: ctx.cwd,
      outputSubdir: outputDir,
      label: `Agent Workflow (${path.basename(wfAbs)})`,
      signal: ctx.abort,
      allowAutoStart,
    });
    if (!res.ok) return { success: false, output: res.error };
    return {
      success: true,
      output: JSON.stringify({ promptId: res.promptId, outputs: res.outputs }, null, 2),
    };
  },
};

export const mediaProbeTool: ToolDefinition = {
  id: 'media_probe',
  description: 'Inspect an image or video file inside the workspace using ffprobe (dimensions, duration, fps, codecs, size).',
  parameters: [
    { name: 'path', type: 'string', description: 'Workspace-relative path to the image or video file', required: true },
  ],
  async execute(args, ctx) {
    const blocked = requireRunnerCompatibleForLocalExec('media_probe');
    if (blocked) return { success: false, output: blocked };
    const p = typeof args.path === 'string' ? args.path.trim() : '';
    if (!p) return { success: false, output: 'path is required' };
    try {
      const info = await probeMedia(p, ctx.cwd, {
        toolId: 'media_probe',
        sessionId: ctx.sessionId,
        agentId: ctx.agentId,
      });
      return { success: true, output: JSON.stringify(info, null, 2) };
    } catch (err) {
      return { success: false, output: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const mediaEditVideoTool: ToolDefinition = {
  id: 'media_edit_video',
  description:
    'Edit a video or image deterministically via FFmpeg inside the workspace (operations: trim, extract_frame, concat, transform, image_edit).',
  parameters: [
    { name: 'operation', type: 'string', description: 'Editing operation: "trim", "extract_frame", "concat", "transform", or "image_edit"', required: true },
    { name: 'outputPath', type: 'string', description: 'Workspace-relative output file path', required: true },
    { name: 'inputPath', type: 'string', description: 'Workspace-relative input file path (for trim, extract_frame, transform, image_edit)', required: false },
    { name: 'inputPaths', type: 'string[]', description: 'Array of workspace-relative clip paths (for concat)', required: false },
    { name: 'startSec', type: 'number', description: 'Start timestamp in seconds', required: false },
    { name: 'endSec', type: 'number', description: 'End timestamp in seconds', required: false },
    { name: 'timestampSec', type: 'number', description: 'Timestamp in seconds for extract_frame', required: false },
    { name: 'width', type: 'number', description: 'Target width in pixels', required: false },
    { name: 'height', type: 'number', description: 'Target height in pixels', required: false },
    { name: 'fps', type: 'number', description: 'Target FPS', required: false },
    { name: 'speed', type: 'number', description: 'Playback speed multiplier (0.25-4.0)', required: false },
    { name: 'muteAudio', type: 'boolean', description: 'Strip audio track', required: false },
    { name: 'format', type: 'string', description: 'Output format: mp4, webm, gif, png, webp, or jpg', required: false },
    { name: 'rotateDeg', type: 'number', description: 'Rotation degrees for image_edit (0, 90, 180, 270)', required: false },
  ],
  async execute(args, ctx) {
    const blocked = requireRunnerCompatibleForLocalExec('media_edit_video');
    if (blocked) return { success: false, output: blocked };

    const op = String(args.operation || '');
    const outPath = typeof args.outputPath === 'string' ? args.outputPath.trim() : '';
    if (!outPath) return { success: false, output: 'outputPath is required' };

    const audit = {
      toolId: 'media_edit_video',
      sessionId: ctx.sessionId,
      agentId: ctx.agentId,
    };

    try {
      if (op === 'trim') {
        const res = await trimVideo(
          String(args.inputPath ?? ''),
          Number(args.startSec),
          Number(args.endSec),
          outPath,
          ctx.cwd,
          true,
          ctx.abort,
          audit,
        );
        return { success: true, output: JSON.stringify(res, null, 2) };
      }
      if (op === 'extract_frame') {
        const res = await extractVideoFrame(
          String(args.inputPath ?? ''),
          Number(args.timestampSec ?? 0),
          outPath,
          ctx.cwd,
          ctx.abort,
          audit,
        );
        return { success: true, output: JSON.stringify(res, null, 2) };
      }
      if (op === 'concat') {
        const paths = Array.isArray(args.inputPaths) ? args.inputPaths.map(String) : [];
        const res = await concatVideos(paths, outPath, ctx.cwd, ctx.abort, audit);
        return { success: true, output: JSON.stringify(res, null, 2) };
      }
      if (op === 'transform') {
        const fmt = args.format === 'webm' || args.format === 'gif' ? args.format : 'mp4';
        const res = await transformVideo(
          String(args.inputPath ?? ''),
          {
            startSec: typeof args.startSec === 'number' ? args.startSec : undefined,
            endSec: typeof args.endSec === 'number' ? args.endSec : undefined,
            width: typeof args.width === 'number' ? args.width : undefined,
            height: typeof args.height === 'number' ? args.height : undefined,
            fps: typeof args.fps === 'number' ? args.fps : undefined,
            speed: typeof args.speed === 'number' ? args.speed : undefined,
            muteAudio: Boolean(args.muteAudio),
            format: fmt,
          },
          outPath,
          ctx.cwd,
          ctx.abort,
          audit,
        );
        return { success: true, output: JSON.stringify(res, null, 2) };
      }
      if (op === 'image_edit') {
        const fmt = args.format === 'webp' || args.format === 'jpg' ? args.format : 'png';
        const rot = args.rotateDeg === 90 || args.rotateDeg === 180 || args.rotateDeg === 270 ? args.rotateDeg : 0;
        const res = await editImageBasic(
          String(args.inputPath ?? ''),
          {
            width: typeof args.width === 'number' ? args.width : undefined,
            height: typeof args.height === 'number' ? args.height : undefined,
            rotateDeg: rot,
            format: fmt,
          },
          outPath,
          ctx.cwd,
          ctx.abort,
          audit,
        );
        return { success: true, output: JSON.stringify(res, null, 2) };
      }
      return { success: false, output: `Unknown media_edit_video operation: ${op}` };
    } catch (err) {
      return { success: false, output: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const mediaTools: ToolDefinition[] = [
  comfyuiListModelsTool,
  comfyuiGenerateImageTool,
  comfyuiGenerateVideoTool,
  comfyuiRunWorkflowTool,
  mediaProbeTool,
  mediaEditVideoTool,
];
