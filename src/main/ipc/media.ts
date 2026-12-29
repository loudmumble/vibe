/**
 * ipc/media.ts — Main-process IPC handlers for ComfyUI Media Studio, FFmpeg
 * image/video editing, project Media Gallery, and optional local ComfyUI process control.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, type BrowserWindow } from 'electron';
import {
  comfyUIClient,
  extractPngMetadata,
  extractPngMetadataFromBuffer,
  type ComfyJobProgressEvent,
} from '../media/comfyui-client';
import {
  COMFYUI_COLAB_NOTEBOOK_URL,
  getPublicComfyUIConfig,
  isLoopbackComfyUrl,
  loadComfyUIConfig,
  parseComfyColabConnectString,
  sanitizeRelativeOutputDir,
  saveComfyUIConfig,
  validateComfyEndpointUrl,
  type ComfyUIConfig,
} from '../media/comfyui-config';
import {
  applyCustomWorkflowParams,
  buildImg2ImgWorkflow,
  buildInpaintWorkflow,
  buildRembgWorkflow,
  buildTxt2ImgWorkflow,
  buildUpscaleWorkflow,
  buildVideoWorkflow,
  inspectCustomWorkflow,
  validateCustomWorkflowJson,
  type BuiltinWorkflowKind,
  type ImageGenerationParams,
  type VideoGenerationParams,
} from '../media/workflow-registry';
import {
  checkFfmpegAvailability,
  concatVideos,
  editImageBasic,
  extractVideoFrame,
  probeMedia,
  transformVideo,
  trimVideo,
  type ImageBasicEditOptions,
  type VideoTransformOptions,
} from '../media/ffmpeg-service';
import { localComfyProcess } from '../media/local-comfy-process';
import { comfyUIEmbedController, type ComfyEmbedBounds } from '../media/comfyui-embed-view';
import { isPathAllowed, realpathOfTarget } from '../orchestrator/tools/path-jail';
import { isRpcInvokeEvent } from '../ipc-bridge';
import { workspaceManager } from '../workspace-manager';
import { sendToActiveWindow } from './shared';

const MEDIA_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.svg',
  '.mp4',
  '.webm',
  '.mov',
  '.mkv',
]);

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv']);
const MAX_INLINE_PREVIEW_BYTES = 25 * 1024 * 1024; // 25 MB data URL safety cap

export interface MediaGalleryItem {
  filePath: string;
  relativePath: string;
  filename: string;
  mediaType: 'image' | 'video';
  mimeType: string;
  sizeBytes: number;
  mtimeMs: number;
  hasComfyMetadata: boolean;
  promptPreview?: string;
}

function getMimeType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.gif': return 'image/gif';
    case '.bmp': return 'image/bmp';
    case '.svg': return 'image/svg+xml';
    case '.mp4': return 'video/mp4';
    case '.webm': return 'video/webm';
    case '.mov': return 'video/quicktime';
    case '.mkv': return 'video/x-matroska';
    default: return 'application/octet-stream';
  }
}

function extractPromptSnippet(meta: { prompt?: Record<string, unknown> }): string | undefined {
  if (!meta.prompt) return undefined;
  for (const node of Object.values(meta.prompt)) {
    if (!node || typeof node !== 'object') continue;
    const n = node as { class_type?: string; inputs?: Record<string, unknown> };
    if (n.class_type === 'CLIPTextEncode' && typeof n.inputs?.text === 'string' && n.inputs.text.trim()) {
      return n.inputs.text.trim().slice(0, 160);
    }
  }
  return undefined;
}

function isPrivateWorktree(dir: string): boolean {
  const norm = realpathOfTarget(path.resolve(dir)).replace(/\\/g, '/');
  return /(?:^|\/)\.vibe\/(?:worktrees|autoresearch)(?:\/|$)/.test(norm);
}

function resolveWorkspaceRoot(event: unknown, cwd?: string): string {
  const active = path.resolve(workspaceManager.getCwd());
  if (isRpcInvokeEvent(event)) {
    const realActive = realpathOfTarget(active);
    if (isPrivateWorktree(realActive)) {
      throw new Error('Remote media operations cannot target a private worktree');
    }
    if (cwd && cwd.trim()) {
      const requested = realpathOfTarget(path.resolve(cwd.trim()));
      if (requested !== realActive) {
        throw new Error('Remote media operations are restricted to the active desktop workspace');
      }
    }
    return active;
  }
  return path.resolve(cwd && cwd.trim() ? cwd.trim() : active);
}

export function registerMediaHandlers(mainWindow: BrowserWindow): void {
  comfyUIEmbedController.attachWindow(mainWindow);

  const emitProgress = (ev: ComfyJobProgressEvent) => {
    sendToActiveWindow('media:progress', ev);
  };

  ipcMain.handle('media:get-config', () => {
    return {
      success: true,
      config: getPublicComfyUIConfig(),
      colabNotebookUrl: COMFYUI_COLAB_NOTEBOOK_URL,
      localProcess: localComfyProcess.getStatus(),
    };
  });

  ipcMain.handle(
    'media:save-config',
    async (event, patch: Partial<ComfyUIConfig> & { clearApiKey?: boolean }) => {
      const safePatch = patch ?? {};
      const fromRpc = isRpcInvokeEvent(event);
      if (fromRpc && ('localComfyDir' in safePatch || 'localPythonPath' in safePatch || 'autoStartLocal' in safePatch)) {
        return {
          success: false,
          error: 'Local ComfyUI launch configuration can only be modified from the desktop app',
        };
      }
      if (fromRpc && 'baseUrl' in safePatch && typeof safePatch.baseUrl === 'string') {
        const current = loadComfyUIConfig();
        const allowLanHttp = typeof safePatch.allowLanHttp === 'boolean' ? safePatch.allowLanHttp : current.allowLanHttp;
        const urlCheck = validateComfyEndpointUrl(safePatch.baseUrl, { allowLanHttp });
        if (urlCheck.ok && isLoopbackComfyUrl(urlCheck.url) && urlCheck.url !== current.baseUrl) {
          return {
            success: false,
            error: 'Loopback ComfyUI endpoint changes can only be made from the desktop app',
          };
        }
      }
      const res = saveComfyUIConfig(safePatch);
      if (!res.ok) return { success: false, error: res.error };
      await comfyUIEmbedController.notifyConfigChanged({ fromRpc });
      return { success: true, config: res.config };
    },
  );

  ipcMain.handle('media:apply-colab-connect', async (event, rawConnect: string) => {
    const parsed = parseComfyColabConnectString(rawConnect);
    if (!parsed.ok) return { success: false, error: parsed.error };
    const saved = saveComfyUIConfig({
      baseUrl: parsed.config.url,
      apiKey: parsed.config.apiKey,
      authScheme: 'bearer',
    });
    if (!saved.ok) return { success: false, error: saved.error };
    await comfyUIEmbedController.notifyConfigChanged({ fromRpc: isRpcInvokeEvent(event) });
    const health = await comfyUIClient.health();
    return {
      success: true,
      config: saved.config,
      preset: parsed.config.preset,
      health,
    };
  });

  ipcMain.handle('media:health', async () => {
    const [health, ffmpeg] = await Promise.all([
      comfyUIClient.health(),
      checkFfmpegAvailability(),
    ]);
    return {
      success: true,
      health,
      ffmpeg,
      localProcess: localComfyProcess.getStatus(),
    };
  });

  ipcMain.handle('media:inventory', async () => {
    try {
      const inventory = await comfyUIClient.getInventory();
      return { success: true, inventory };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('media:free-vram', async () => {
    const ok = await comfyUIClient.freeVram(true);
    return { success: ok, ...(ok ? {} : { error: 'Failed to free ComfyUI VRAM' }) };
  });

  ipcMain.handle('media:cancel-job', async (_event, jobId?: string) => {
    if (jobId) {
      const ok = await comfyUIClient.cancelJob(jobId);
      return { success: ok, ...(ok ? {} : { error: 'Active job not found or backend did not confirm cancellation' }) };
    }
    const ok = await comfyUIClient.interrupt();
    return { success: ok, ...(ok ? {} : { error: 'ComfyUI server did not confirm interrupt' }) };
  });

  ipcMain.handle('media:job-status', (_event, jobId: string) => {
    const id = typeof jobId === 'string' ? jobId.trim() : '';
    if (!id) return { success: false, error: 'jobId is required' };
    return { success: true, job: comfyUIClient.getJobStatus(id) };
  });

  ipcMain.handle('media:start-local', async (_event, dir?: string, pythonPath?: string) => {
    const res = await localComfyProcess.start(dir, pythonPath);
    if (!res.ok) return { success: false, error: res.error };
    return { success: true, status: res.status };
  });

  ipcMain.handle('media:stop-local', () => {
    return { success: true, status: localComfyProcess.stop() };
  });

  ipcMain.handle(
    'media:run-builtin',
    async (
      event,
      payload: {
        kind: BuiltinWorkflowKind;
        workspaceRoot: string;
        outputSubdir?: string;
        imageParams?: ImageGenerationParams & {
          sourceImagePath?: string;
          maskPngBase64?: string;
          controlNetImagePath?: string;
        };
        videoParams?: VideoGenerationParams & {
          sourceImagePath?: string;
        };
      },
    ) => {
      try {
        const fromRpc = isRpcInvokeEvent(event);
        const allowAutoStart = !fromRpc;
        const workspaceRoot = resolveWorkspaceRoot(event, payload.workspaceRoot);
        let graph;
        let label = 'ComfyUI Generation';

        if (payload.kind.startsWith('image-')) {
          const p = { ...(payload.imageParams ?? ({} as ImageGenerationParams)) };
          if (
            p.architecture &&
            p.architecture !== 'checkpoint' &&
            (p.hasGgufLoader === undefined || p.hasGgufClipLoader === undefined)
          ) {
            try {
              await comfyUIClient.ensureLocalComfyReady({ allowAutoStart });
              const inv = await comfyUIClient.getInventory();
              if (p.hasGgufLoader === undefined) p.hasGgufLoader = inv.hasGgufLoader;
              if (p.hasGgufClipLoader === undefined) p.hasGgufClipLoader = inv.hasGgufClipLoader;
              if (p.hasFluxGuidance === undefined) p.hasFluxGuidance = inv.hasFluxGuidance;
              if (p.hasAuraFlowShift === undefined) p.hasAuraFlowShift = inv.hasAuraFlowShift;
              if (p.hasQwenImageEditNode === undefined) p.hasQwenImageEditNode = inv.hasQwenImageEdit;
            } catch {
              // Let runWorkflow surface offline / connectivity error cleanly
            }
          }
          if (payload.imageParams?.sourceImagePath) {
            const uploaded = await comfyUIClient.uploadWorkspaceImage(
              payload.imageParams.sourceImagePath,
              workspaceRoot,
              undefined,
              { allowAutoStart },
            );
            p.inputImageName = uploaded.name;
          }
          if (payload.imageParams?.maskPngBase64) {
            const cleanB64 = payload.imageParams.maskPngBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
            const buf = Buffer.from(cleanB64, 'base64');
            const uploadedMask = await comfyUIClient.uploadImageBuffer(
              buf,
              `vibe_mask_${Date.now()}.png`,
              undefined,
              { allowAutoStart },
            );
            p.maskImageName = uploadedMask.name;
          }
          if (payload.imageParams?.controlNetImagePath) {
            const uploadedCn = await comfyUIClient.uploadWorkspaceImage(
              payload.imageParams.controlNetImagePath,
              workspaceRoot,
              undefined,
              { allowAutoStart },
            );
            p.controlNetImageName = uploadedCn.name;
          }

          switch (payload.kind) {
            case 'image-txt2img':
              label = 'ComfyUI Text-to-Image';
              graph = buildTxt2ImgWorkflow(p);
              break;
            case 'image-img2img':
              label = 'ComfyUI Image-to-Image';
              graph = buildImg2ImgWorkflow(p);
              break;
            case 'image-inpaint':
              label = 'ComfyUI Mask Inpaint';
              graph = buildInpaintWorkflow(p);
              break;
            case 'image-upscale':
              label = 'ComfyUI Upscale';
              graph = buildUpscaleWorkflow(p);
              break;
            case 'image-rembg':
              label = 'ComfyUI Remove BG';
              graph = buildRembgWorkflow(p);
              break;
            default:
              return { success: false, error: `Unsupported image workflow kind: ${payload.kind}` };
          }
        } else {
          const vp = { ...(payload.videoParams ?? ({} as VideoGenerationParams)) };
          if (payload.videoParams?.sourceImagePath) {
            const uploaded = await comfyUIClient.uploadWorkspaceImage(
              payload.videoParams.sourceImagePath,
              workspaceRoot,
              undefined,
              { allowAutoStart },
            );
            vp.inputImageName = uploaded.name;
          }
          label = payload.kind === 'video-img2vid' ? 'ComfyUI Image-to-Video' : 'ComfyUI Text-to-Video';
          graph = buildVideoWorkflow(vp);
        }

        const result = await comfyUIClient.runWorkflow(graph, {
          workspaceRoot,
          outputSubdir: payload.outputSubdir,
          label,
          allowAutoStart,
          onProgress: emitProgress,
        });
        if (!result.ok) {
          return { success: false, jobId: result.jobId, error: result.error, cancelled: result.cancelled };
        }
        return { success: true, jobId: result.jobId, promptId: result.promptId, outputs: result.outputs };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('media:inspect-workflow', (_event, rawJson: string) => {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      const valid = validateCustomWorkflowJson(parsed);
      if (!valid.ok) return { success: false, error: valid.error };
      return {
        success: true,
        nodeCount: Object.keys(valid.graph).length,
        params: inspectCustomWorkflow(valid.graph),
      };
    } catch (err) {
      return { success: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
  });

  ipcMain.handle(
    'media:run-custom-workflow',
    async (
      event,
      payload: {
        rawJson: string;
        overrides?: Record<string, string | number | boolean>;
        workspaceRoot: string;
        outputSubdir?: string;
        label?: string;
        jobId?: string;
      },
    ) => {
      try {
        const allowAutoStart = !isRpcInvokeEvent(event);
        const parsed = JSON.parse(payload.rawJson) as unknown;
        const valid = validateCustomWorkflowJson(parsed);
        if (!valid.ok) return { success: false, error: valid.error };
        const graph = payload.overrides ? applyCustomWorkflowParams(valid.graph, payload.overrides) : valid.graph;
        const requestedJobId =
          typeof payload.jobId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(payload.jobId.trim())
            ? payload.jobId.trim()
            : undefined;
        const res = await comfyUIClient.runWorkflow(graph, {
          jobId: requestedJobId,
          workspaceRoot: resolveWorkspaceRoot(event, payload.workspaceRoot),
          outputSubdir: payload.outputSubdir,
          label: payload.label || 'ComfyUI Custom Workflow',
          allowAutoStart,
          onProgress: emitProgress,
        });
        if (!res.ok) return { success: false, jobId: res.jobId, error: res.error, cancelled: res.cancelled };
        return { success: true, jobId: res.jobId, promptId: res.promptId, outputs: res.outputs };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('media:list-gallery', async (event, workspaceRootRaw: string, subdir?: string) => {
    try {
      const workspaceRoot = resolveWorkspaceRoot(event, workspaceRootRaw);
      const cfg = loadComfyUIConfig();
      const relDir = sanitizeRelativeOutputDir(subdir ?? cfg.outputDir);
      const absDir = path.resolve(workspaceRoot, relDir);
      if (!isPathAllowed(absDir, { cwd: workspaceRoot }, 'read')) {
        return { success: false, error: 'Gallery directory outside workspace boundary' };
      }
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(absDir, { withFileTypes: true });
      } catch (readErr: unknown) {
        if ((readErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { success: true, items: [], outputDir: relDir };
        }
        throw readErr;
      }
      const items: MediaGalleryItem[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!MEDIA_EXTS.has(ext)) continue;
        const full = path.join(absDir, entry.name);
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(full);
        } catch {
          continue;
        }
        const meta = ext === '.png' ? extractPngMetadata(full) : {};
        items.push({
          filePath: full,
          relativePath: path.relative(workspaceRoot, full).replace(/\\/g, '/'),
          filename: entry.name,
          mediaType: VIDEO_EXTS.has(ext) ? 'video' : 'image',
          mimeType: getMimeType(full),
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          hasComfyMetadata: Boolean(meta.prompt || meta.workflow),
          promptPreview: extractPromptSnippet(meta),
        });
      }
      items.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return { success: true, items: items.slice(0, 200), outputDir: relDir };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('media:read-asset', async (event, filePathRaw: string, workspaceRootRaw?: string) => {
    try {
      const workspaceRoot = resolveWorkspaceRoot(event, workspaceRootRaw);
      const resolved = path.resolve(workspaceRoot, filePathRaw);
      if (!isPathAllowed(resolved, { cwd: workspaceRoot }, 'read')) {
        return { success: false, error: 'Refused to read media asset outside workspace' };
      }
      const real = realpathOfTarget(resolved);
      if (!isPathAllowed(real, { cwd: workspaceRoot }, 'read')) {
        return { success: false, error: 'Refused to follow symlink outside workspace' };
      }
      const stat = await fs.promises.stat(real);
      if (!stat.isFile()) {
        return { success: false, error: 'Target is not a regular file' };
      }
      const ext = path.extname(real).toLowerCase();
      if (!MEDIA_EXTS.has(ext)) {
        return { success: false, error: `Unsupported media file extension: ${ext}` };
      }
      if (stat.size > MAX_INLINE_PREVIEW_BYTES) {
        return {
          success: false,
          error: `File is ${Math.round(stat.size / (1024 * 1024))} MB (exceeds 25 MB inline preview cap)`,
        };
      }
      const mimeType = getMimeType(real);
      const buf = await fs.promises.readFile(real);
      const b64 = buf.toString('base64');
      const metadata = ext === '.png' ? extractPngMetadataFromBuffer(buf) : {};
      return {
        success: true,
        filePath: real,
        filename: path.basename(real),
        mediaType: VIDEO_EXTS.has(ext) ? 'video' : 'image',
        mimeType,
        sizeBytes: stat.size,
        dataUrl: `data:${mimeType};base64,${b64}`,
        metadata,
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('media:delete-asset', async (event, filePathRaw: string, workspaceRootRaw?: string) => {
    try {
      const workspaceRoot = resolveWorkspaceRoot(event, workspaceRootRaw);
      const resolved = path.resolve(workspaceRoot, filePathRaw);
      if (!isPathAllowed(resolved, { cwd: workspaceRoot }, 'write')) {
        return { success: false, error: 'Refused to delete media asset outside workspace' };
      }
      const ext = path.extname(resolved).toLowerCase();
      if (!MEDIA_EXTS.has(ext)) {
        return { success: false, error: 'Refused to delete non-media file via media:delete-asset' };
      }
      await fs.promises.unlink(resolved);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── FFmpeg / FFprobe deterministic editing handlers ─────────────────────

  ipcMain.handle('media:probe', async (event, filePathRaw: string, workspaceRootRaw: string) => {
    try {
      const info = await probeMedia(filePathRaw, resolveWorkspaceRoot(event, workspaceRootRaw));
      return { success: true, info };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'media:extract-frame',
    async (event, payload: { inputPath: string; timestampSec: number; outputPath?: string; workspaceRoot: string }) => {
      try {
        const root = resolveWorkspaceRoot(event, payload.workspaceRoot);
        const cfg = loadComfyUIConfig();
        const out =
          payload.outputPath ||
          path.join(cfg.outputDir, `frame_${path.basename(payload.inputPath, path.extname(payload.inputPath))}_${Date.now()}.png`);
        const res = await extractVideoFrame(payload.inputPath, payload.timestampSec, out, root);
        return { success: true, ...res, relativePath: path.relative(root, res.outputPath).replace(/\\/g, '/') };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'media:trim-video',
    async (
      event,
      payload: { inputPath: string; startSec: number; endSec: number; outputPath?: string; reencode?: boolean; workspaceRoot: string },
    ) => {
      try {
        const root = resolveWorkspaceRoot(event, payload.workspaceRoot);
        const cfg = loadComfyUIConfig();
        const reencode = payload.reencode ?? true;
        const inputExt = path.extname(payload.inputPath).toLowerCase() || '.mp4';
        const defaultExt = reencode && inputExt !== '.webm' && inputExt !== '.mp4' && inputExt !== '.mov' && inputExt !== '.mkv'
          ? '.mp4'
          : inputExt;
        const out =
          payload.outputPath ||
          path.join(cfg.outputDir, `trim_${path.basename(payload.inputPath, path.extname(payload.inputPath))}_${Date.now()}${defaultExt}`);
        const res = await trimVideo(payload.inputPath, payload.startSec, payload.endSec, out, root, reencode);
        return { success: true, ...res, relativePath: path.relative(root, res.outputPath).replace(/\\/g, '/') };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'media:concat-videos',
    async (event, payload: { inputPaths: string[]; outputPath?: string; workspaceRoot: string }) => {
      try {
        const root = resolveWorkspaceRoot(event, payload.workspaceRoot);
        const cfg = loadComfyUIConfig();
        const out = payload.outputPath || path.join(cfg.outputDir, `merged_${Date.now()}.mp4`);
        const res = await concatVideos(payload.inputPaths, out, root);
        return { success: true, ...res, relativePath: path.relative(root, res.outputPath).replace(/\\/g, '/') };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'media:transform-video',
    async (event, payload: { inputPath: string; options: VideoTransformOptions; outputPath?: string; workspaceRoot: string }) => {
      try {
        const root = resolveWorkspaceRoot(event, payload.workspaceRoot);
        const cfg = loadComfyUIConfig();
        const fmt = payload.options?.format ?? 'mp4';
        const out =
          payload.outputPath ||
          path.join(cfg.outputDir, `edit_${path.basename(payload.inputPath, path.extname(payload.inputPath))}_${Date.now()}.${fmt}`);
        const res = await transformVideo(payload.inputPath, payload.options ?? {}, out, root);
        return { success: true, ...res, relativePath: path.relative(root, res.outputPath).replace(/\\/g, '/') };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'media:edit-image-basic',
    async (event, payload: { inputPath: string; options: ImageBasicEditOptions; outputPath?: string; workspaceRoot: string }) => {
      try {
        const root = resolveWorkspaceRoot(event, payload.workspaceRoot);
        const cfg = loadComfyUIConfig();
        const fmt = payload.options?.format ?? 'png';
        const out =
          payload.outputPath ||
          path.join(cfg.outputDir, `img_${path.basename(payload.inputPath, path.extname(payload.inputPath))}_${Date.now()}.${fmt}`);
        const res = await editImageBasic(payload.inputPath, payload.options ?? {}, out, root);
        return { success: true, ...res, relativePath: path.relative(root, res.outputPath).replace(/\\/g, '/') };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // Pure graph serializer so users can materialize any built-in workflow as editable workflow_api.json
  ipcMain.handle(
    'media:build-builtin-graph',
    (
      _event,
      payload: {
        kind: BuiltinWorkflowKind;
        imageParams?: ImageGenerationParams;
        videoParams?: VideoGenerationParams;
      },
    ) => {
      try {
        let graph: Record<string, unknown>;
        const splitExtras = payload.imageParams?.architecture && payload.imageParams.architecture !== 'checkpoint'
          ? {
              architecture: payload.imageParams.architecture,
              unetName: payload.imageParams.unetName,
              clipName: payload.imageParams.clipName,
              clipName2: payload.imageParams.clipName2,
              vaeName: payload.imageParams.vaeName,
              weightDtype: payload.imageParams.weightDtype,
              guidance: payload.imageParams.guidance,
              shift: payload.imageParams.shift,
              hasGgufLoader: payload.imageParams.hasGgufLoader,
              hasGgufClipLoader: payload.imageParams.hasGgufClipLoader,
              hasFluxGuidance: payload.imageParams.hasFluxGuidance,
              hasAuraFlowShift: payload.imageParams.hasAuraFlowShift,
              hasQwenImageEditNode: payload.imageParams.hasQwenImageEditNode,
            }
          : {};
        switch (payload.kind) {
          case 'image-txt2img':
            graph = buildTxt2ImgWorkflow({
              ...splitExtras,
              prompt: payload.imageParams?.prompt || 'studio lighting, detailed concept art',
              negativePrompt: payload.imageParams?.negativePrompt,
              checkpoint: payload.imageParams?.checkpoint || 'sd_xl_base_1.0.safetensors',
              width: payload.imageParams?.width,
              height: payload.imageParams?.height,
              steps: payload.imageParams?.steps,
              cfg: payload.imageParams?.cfg,
              sampler: payload.imageParams?.sampler,
              scheduler: payload.imageParams?.scheduler,
              seed: payload.imageParams?.seed,
              batchSize: payload.imageParams?.batchSize,
              loraName: payload.imageParams?.loraName,
              loraStrength: payload.imageParams?.loraStrength,
              controlNetName: payload.imageParams?.controlNetName,
              controlNetImageName: payload.imageParams?.controlNetName ? 'guide.png' : undefined,
              controlNetStrength: payload.imageParams?.controlNetStrength,
            });
            break;
          case 'image-img2img':
            graph = buildImg2ImgWorkflow({
              ...splitExtras,
              prompt: payload.imageParams?.prompt || 'refined high detail render',
              negativePrompt: payload.imageParams?.negativePrompt,
              checkpoint: payload.imageParams?.checkpoint || 'sd_xl_base_1.0.safetensors',
              inputImageName: 'input.png',
              denoise: payload.imageParams?.denoise,
              steps: payload.imageParams?.steps,
              cfg: payload.imageParams?.cfg,
              sampler: payload.imageParams?.sampler,
              scheduler: payload.imageParams?.scheduler,
              seed: payload.imageParams?.seed,
              loraName: payload.imageParams?.loraName,
              loraStrength: payload.imageParams?.loraStrength,
            });
            break;
          case 'image-inpaint':
            graph = buildInpaintWorkflow({
              ...splitExtras,
              prompt: payload.imageParams?.prompt || 'seamless inpainted detail',
              negativePrompt: payload.imageParams?.negativePrompt,
              checkpoint: payload.imageParams?.checkpoint || 'sd_xl_base_1.0.safetensors',
              inputImageName: 'input.png',
              maskImageName: 'mask.png',
              denoise: payload.imageParams?.denoise,
              steps: payload.imageParams?.steps,
              cfg: payload.imageParams?.cfg,
              sampler: payload.imageParams?.sampler,
              scheduler: payload.imageParams?.scheduler,
              seed: payload.imageParams?.seed,
            });
            break;
          case 'image-upscale':
            graph = buildUpscaleWorkflow({
              inputImageName: 'input.png',
              upscaleModel: payload.imageParams?.upscaleModel || '4x-UltraSharp.pth',
            });
            break;
          case 'image-rembg':
            graph = buildRembgWorkflow({
              inputImageName: 'input.png',
              rembgNodeClass: payload.imageParams?.rembgNodeClass || 'RMBG',
            });
            break;
          case 'video-txt2vid':
          case 'video-img2vid':
            graph = buildVideoWorkflow({
              prompt: payload.videoParams?.prompt || 'cinematic smooth camera pan',
              negativePrompt: payload.videoParams?.negativePrompt,
              checkpoint: payload.videoParams?.checkpoint || 'ltx-video-2b-v0.9.5.safetensors',
              engine: payload.videoParams?.engine || 'ltx',
              width: payload.videoParams?.width,
              height: payload.videoParams?.height,
              frames: payload.videoParams?.frames,
              fps: payload.videoParams?.fps,
              steps: payload.videoParams?.steps,
              cfg: payload.videoParams?.cfg,
              seed: payload.videoParams?.seed,
              inputImageName: payload.kind === 'video-img2vid' ? 'keyframe.png' : undefined,
              hasVhsVideoCombine: payload.videoParams?.hasVhsVideoCombine,
            });
            break;
          default:
            return { success: false, error: `Unsupported workflow kind: ${String(payload.kind)}` };
        }
        const validated = validateCustomWorkflowJson(graph);
        if (!validated.ok) return { success: false, error: validated.error };
        const params = inspectCustomWorkflow(validated.graph);
        return {
          success: true,
          json: JSON.stringify(validated.graph, null, 2),
          nodeCount: Object.keys(validated.graph).length,
          params,
        };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // Desktop-only embedded live ComfyUI WebContentsView controls (explicitly refused over HTTP RPC)
  const refuseEmbedRpc = {
    success: false,
    error: 'Embedded ComfyUI WebContentsView is restricted to the desktop app',
  };

  ipcMain.handle('media:embed-show', async (event, bounds: ComfyEmbedBounds) => {
    if (isRpcInvokeEvent(event)) return refuseEmbedRpc;
    return comfyUIEmbedController.show(bounds);
  });

  ipcMain.handle('media:embed-bounds', (event, bounds: ComfyEmbedBounds) => {
    if (isRpcInvokeEvent(event)) return refuseEmbedRpc;
    return comfyUIEmbedController.setBounds(bounds);
  });

  ipcMain.handle('media:embed-hide', (event) => {
    if (isRpcInvokeEvent(event)) return refuseEmbedRpc;
    return comfyUIEmbedController.hide();
  });

  ipcMain.handle('media:embed-reload', async (event) => {
    if (isRpcInvokeEvent(event)) return refuseEmbedRpc;
    return comfyUIEmbedController.reload();
  });

  ipcMain.handle('media:embed-status', (event) => {
    if (isRpcInvokeEvent(event)) return refuseEmbedRpc;
    return { success: true, status: comfyUIEmbedController.getStatus() };
  });

  ipcMain.handle('media:embed-approve-origin', (event, origin: string) => {
    if (isRpcInvokeEvent(event)) return refuseEmbedRpc;
    return comfyUIEmbedController.approveOrigin(origin);
  });
}

export function teardownMediaHandlers(): void {
  comfyUIEmbedController.destroy();
  localComfyProcess.stop();
}
