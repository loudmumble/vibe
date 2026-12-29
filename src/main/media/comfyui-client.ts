/**
 * comfyui-client.ts — HTTP + WebSocket client for ComfyUI (local, LAN/Tailscale, or Colab GPU).
 *
 * Capabilities:
 *  - Health & GPU VRAM probe (`GET /system_stats`)
 *  - Model & node inventory discovery (`GET /object_info`)
 *  - Image & mask upload (`POST /upload/image`)
 *  - Workflow queueing & live WebSocket progress / latent preview frames (`/ws?clientId=...`)
 *  - Safe output download (`GET /view`) with traversal protection and bounded size cap
 *  - Interrupt (`POST /interrupt`) and VRAM release (`POST /free`)
 *  - GPU permit coordination via `localInferenceScheduler` and visibility via `backgroundActivityRegistry`
 *  - Pure-Node PNG `tEXt` chunk reader for ComfyUI embedded prompt/workflow metadata
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import {
  buildComfyAuthHeaders,
  isLoopbackComfyUrl,
  isTrustedLocalComfyTree,
  loadComfyUIConfig,
  sanitizeRelativeOutputDir,
  validateComfyEndpointUrl,
  type ComfyUIConfig,
} from './comfyui-config';
import { localComfyProcess } from './local-comfy-process';
import type { ComfyPromptGraph } from './workflow-registry';
import { backgroundActivityRegistry } from '../orchestrator/background-activity';
import { localInferenceScheduler } from '../orchestrator/local-inference-scheduler';
import { redactSecrets } from '../orchestrator/secret-redactor';
import { isPathAllowed, realpathOfTarget } from '../orchestrator/tools/path-jail';

const MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024; // 250 MB cap for generated videos
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB cap for uploaded source/mask images
const DEFAULT_JOB_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes (video renders can take several minutes)

export interface ComfyHealthResult {
  online: boolean;
  baseUrl: string;
  isLocal: boolean;
  comfyVersion?: string;
  pytorchVersion?: string;
  gpuName?: string;
  vramTotalBytes?: number;
  vramFreeBytes?: number;
  queueRunning?: number;
  queuePending?: number;
  error?: string;
}

export interface ComfyInventory {
  checkpoints: string[];
  unets: string[];
  ggufUnets: string[];
  clips: string[];
  ggufClips: string[];
  clipTypes: string[];
  vaes: string[];
  loras: string[];
  controlnets: string[];
  upscalers: string[];
  samplers: string[];
  schedulers: string[];
  hasGgufLoader: boolean;
  hasGgufClipLoader: boolean;
  hasDualClipLoader: boolean;
  hasFluxGuidance: boolean;
  hasAuraFlowShift: boolean;
  hasQwenImageEdit: boolean;
  hasQwenImageSupport: boolean;
  hasFluxSupport: boolean;
  hasSd35Support: boolean;
  hasVhsVideoCombine: boolean;
  hasLtxVideo: boolean;
  hasWanVideo: boolean;
  hasAnimateDiff: boolean;
  rembgNodeClass: string | null;
}

export interface ComfyJobProgressEvent {
  jobId: string;
  status: 'queued' | 'running' | 'downloading' | 'completed' | 'failed' | 'cancelled';
  node?: string;
  step?: number;
  maxSteps?: number;
  percent?: number;
  previewDataUrl?: string;
  message?: string;
  outputs?: ComfySavedOutput[];
  error?: string;
}

export interface ComfySavedOutput {
  filePath: string;
  relativePath: string;
  filename: string;
  mediaType: 'image' | 'video';
  mimeType: string;
  sizeBytes: number;
}

export interface RunComfyWorkflowOptions {
  workspaceRoot: string;
  outputSubdir?: string;
  label?: string;
  jobId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  configOverride?: ComfyUIConfig;
  /** Allow auto-starting a configured local ComfyUI process when offline (default true; set false for remote RPC callers). */
  allowAutoStart?: boolean;
  onProgress?: (event: ComfyJobProgressEvent) => void;
}

export interface RunComfyWorkflowResult {
  ok: true;
  jobId: string;
  promptId: string;
  outputs: ComfySavedOutput[];
}

export interface RunComfyWorkflowError {
  ok: false;
  jobId: string;
  error: string;
  cancelled?: boolean;
}

/** Validate a ComfyUI remote artifact filename/subfolder against path traversal. */
export function isSafeComfyArtifactComponent(value: string, allowEmpty = false): boolean {
  if (!value) return allowEmpty;
  if (value.length > 240) return false;
  if (value.includes('\0') || value.includes('..') || value.startsWith('/') || value.startsWith('\\')) {
    return false;
  }
  if (/^[A-Za-z]:/.test(value)) return false;
  return true;
}

function classifyOutputMedia(filename: string): { mediaType: 'image' | 'video'; mimeType: string } {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case '.mp4':
      return { mediaType: 'video', mimeType: 'video/mp4' };
    case '.webm':
      return { mediaType: 'video', mimeType: 'video/webm' };
    case '.mov':
      return { mediaType: 'video', mimeType: 'video/quicktime' };
    case '.mkv':
      return { mediaType: 'video', mimeType: 'video/x-matroska' };
    case '.gif':
      return { mediaType: 'image', mimeType: 'image/gif' };
    case '.webp':
      return { mediaType: 'image', mimeType: 'image/webp' };
    case '.jpg':
    case '.jpeg':
      return { mediaType: 'image', mimeType: 'image/jpeg' };
    default:
      return { mediaType: 'image', mimeType: 'image/png' };
  }
}

function extractComboList(objectInfo: Record<string, unknown>, nodeName: string, inputName: string): string[] {
  const node = objectInfo[nodeName] as { input?: { required?: Record<string, unknown>; optional?: Record<string, unknown> } } | undefined;
  const spec = node?.input?.required?.[inputName] ?? node?.input?.optional?.[inputName];
  if (Array.isArray(spec) && Array.isArray(spec[0])) {
    return spec[0].filter((x): x is string => typeof x === 'string');
  }
  return [];
}

const MAX_PNG_TEXT_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_PNG_CHUNKS = 2048;

function parsePngTextChunkPayload(
  chunkBuf: Buffer,
  result: { prompt?: Record<string, unknown>; workflow?: Record<string, unknown> },
): void {
  const nul = chunkBuf.indexOf(0);
  if (nul <= 0 || nul >= chunkBuf.length) return;
  const key = chunkBuf.subarray(0, nul).toString('latin1');
  if (key !== 'prompt' && key !== 'workflow') return;
  const text = chunkBuf.subarray(nul + 1).toString('utf8');
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (key === 'prompt') result.prompt = parsed;
    else result.workflow = parsed;
  } catch {
    // Ignore non-JSON chunk
  }
}

/**
 * Parse ComfyUI embedded `prompt` / `workflow` PNG `tEXt` chunks from an
 * already-loaded Buffer (avoids a redundant second file read in preview routes).
 */
export function extractPngMetadataFromBuffer(
  buf: Buffer,
): { prompt?: Record<string, unknown>; workflow?: Record<string, unknown> } {
  if (buf.length < 8) return {};
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    return {};
  }
  let offset = 8;
  let chunks = 0;
  const result: { prompt?: Record<string, unknown>; workflow?: Record<string, unknown> } = {};
  while (offset + 12 <= buf.length && chunks < MAX_PNG_CHUNKS) {
    chunks++;
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length || len > 0x7fffffff) break;
    if (type === 'tEXt' && len <= MAX_PNG_TEXT_CHUNK_BYTES) {
      parsePngTextChunkPayload(buf.subarray(dataStart, dataEnd), result);
      if (result.prompt && result.workflow) break;
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4; // skip CRC32
  }
  return result;
}

/**
 * Pure-Node PNG `tEXt` chunk reader for ComfyUI embedded metadata (`prompt`, `workflow`).
 * Steps 8-byte PNG chunk headers and skips pixel payloads (`IDAT`) so large PNGs
 * require only a few hundred bytes of I/O instead of loading megabytes into RAM.
 */
export function extractPngMetadata(filePath: string): { prompt?: Record<string, unknown>; workflow?: Record<string, unknown> } {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(8);
      if (fs.readSync(fd, header, 0, 8, 0) < 8) return {};
      // PNG signature: 89 50 4E 47 0D 0A 1A 0A
      if (
        header[0] !== 0x89 ||
        header[1] !== 0x50 ||
        header[2] !== 0x4e ||
        header[3] !== 0x47
      ) {
        return {};
      }

      const MAX_PNG_TOTAL_TEXT_READ_BYTES = 8 * 1024 * 1024;
      const stat = fs.fstatSync(fd);
      let offset = 8;
      let chunks = 0;
      let totalTextBytesRead = 0;
      const chunkHdr = Buffer.alloc(8);
      const result: { prompt?: Record<string, unknown>; workflow?: Record<string, unknown> } = {};
      while (offset + 12 <= stat.size && chunks < MAX_PNG_CHUNKS) {
        chunks++;
        if (fs.readSync(fd, chunkHdr, 0, 8, offset) < 8) break;
        const len = chunkHdr.readUInt32BE(0);
        const type = chunkHdr.subarray(4, 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + len;
        if (dataEnd > stat.size || len > 0x7fffffff) break;

        if (type === 'tEXt' && len > 0 && len <= MAX_PNG_TEXT_CHUNK_BYTES) {
          if (totalTextBytesRead + len > MAX_PNG_TOTAL_TEXT_READ_BYTES) {
            break;
          }
          totalTextBytesRead += len;
          const payload = Buffer.alloc(len);
          if (fs.readSync(fd, payload, 0, len, dataStart) === len) {
            parsePngTextChunkPayload(payload, result);
          }
          if (result.prompt && result.workflow) break;
        } else if (type === 'IEND') {
          break;
        }
        offset = dataEnd + 4; // skip CRC32
      }
      return result;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {};
  }
}

interface ActiveComfyJob {
  abortCtrl: AbortController;
  cfg: ComfyUIConfig;
  promptId?: string;
  clientId?: string;
}

export interface ComfyJobStatusSnapshot {
  jobId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'not_found';
  promptId?: string;
  outputs?: ComfySavedOutput[];
  error?: string;
  updatedAt: number;
}

const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_RECENT_JOB_STATUSES = 30;

function isStrictlyInsideDir(targetCanonical: string, rootCanonical: string): boolean {
  const prefix = rootCanonical.endsWith(path.sep) ? rootCanonical : rootCanonical + path.sep;
  return targetCanonical === rootCanonical || targetCanonical.startsWith(prefix);
}

export class ComfyUIClient {
  private readonly activeJobs = new Map<string, ActiveComfyJob>();
  private readonly jobStatuses = new Map<string, ComfyJobStatusSnapshot>();

  private setJobStatus(snapshot: ComfyJobStatusSnapshot): void {
    this.jobStatuses.set(snapshot.jobId, snapshot);
    if (this.jobStatuses.size > MAX_RECENT_JOB_STATUSES) {
      const oldestKey = this.jobStatuses.keys().next().value;
      if (oldestKey && !this.activeJobs.has(oldestKey)) {
        this.jobStatuses.delete(oldestKey);
      }
    }
  }

  public getJobStatus(jobId: string): ComfyJobStatusSnapshot {
    const existing = this.jobStatuses.get(jobId);
    if (existing) return existing;
    if (this.activeJobs.has(jobId)) {
      return {
        jobId,
        status: 'running',
        promptId: this.activeJobs.get(jobId)?.promptId,
        updatedAt: Date.now(),
      };
    }
    return { jobId, status: 'not_found', updatedAt: Date.now() };
  }

  private resolveConfig(override?: ComfyUIConfig): ComfyUIConfig {
    const cfg = override ?? loadComfyUIConfig();
    const check = validateComfyEndpointUrl(cfg.baseUrl, {
      allowLanHttp: cfg.allowLanHttp,
      hasApiKey: Boolean(cfg.apiKey),
    });
    if (!check.ok) {
      throw new Error(check.error);
    }
    return { ...cfg, baseUrl: check.url };
  }

  private async safeFetch(
    cfg: ComfyUIConfig,
    endpointPath: string,
    init: RequestInit = {},
    timeoutMs = 15_000,
    allowRedirectResponse = false,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const mergedSignal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    try {
      const res = await fetch(`${cfg.baseUrl}${endpointPath}`, {
        ...init,
        redirect: 'manual',
        signal: mergedSignal,
        headers: {
          ...buildComfyAuthHeaders(cfg),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      if (!allowRedirectResponse && res.status >= 300 && res.status < 400) {
        throw new Error(`ComfyUI request to ${endpointPath} was redirected (HTTP ${res.status}); redirects are blocked`);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchJson<T>(
    cfg: ComfyUIConfig,
    endpointPath: string,
    init: RequestInit = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    try {
      const res = await this.safeFetch(cfg, endpointPath, init, timeoutMs);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          redactSecrets(`ComfyUI HTTP ${res.status} on ${endpointPath}: ${text.slice(0, 300)}`, { force: true }),
        );
      }
      return (await res.json()) as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(msg, { force: true }));
    }
  }

  public async health(configOverride?: ComfyUIConfig): Promise<ComfyHealthResult> {
    let cfg: ComfyUIConfig;
    try {
      cfg = this.resolveConfig(configOverride);
    } catch (err) {
      return {
        online: false,
        baseUrl: configOverride?.baseUrl ?? '',
        isLocal: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const isLocal = isLoopbackComfyUrl(cfg.baseUrl);
    try {
      const [stats, queue] = await Promise.all([
        this.fetchJson<{
          system?: { comfyui_version?: string; pytorch_version?: string };
          devices?: Array<{ name?: string; vram_total?: number; vram_free?: number }>;
        }>(cfg, '/system_stats', {}, 5_000),
        this.fetchJson<{ queue_running?: unknown[]; queue_pending?: unknown[] }>(cfg, '/queue', {}, 5_000).catch(
          () => ({ queue_running: [], queue_pending: [] }),
        ),
      ]);
      const gpu = stats.devices?.[0];
      return {
        online: true,
        baseUrl: cfg.baseUrl,
        isLocal,
        comfyVersion: stats.system?.comfyui_version,
        pytorchVersion: stats.system?.pytorch_version,
        gpuName: gpu?.name,
        vramTotalBytes: gpu?.vram_total,
        vramFreeBytes: gpu?.vram_free,
        queueRunning: Array.isArray(queue.queue_running) ? queue.queue_running.length : 0,
        queuePending: Array.isArray(queue.queue_pending) ? queue.queue_pending.length : 0,
      };
    } catch (err) {
      return {
        online: false,
        baseUrl: cfg.baseUrl,
        isLocal,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async getInventory(configOverride?: ComfyUIConfig): Promise<ComfyInventory> {
    const cfg = this.resolveConfig(configOverride);
    const info = await this.fetchJson<Record<string, unknown>>(cfg, '/object_info', {}, 20_000);
    const nodeNames = new Set(Object.keys(info));

    const rembgCandidates = [
      'ImageRemoveBackground+',
      'BRIA_RMBG_Zho',
      'RMBG',
      'BiRefNetUltra',
      'InspyrenetRembg',
    ];
    const rembgNodeClass = rembgCandidates.find((c) => nodeNames.has(c)) ?? null;

    const checkpoints = extractComboList(info, 'CheckpointLoaderSimple', 'ckpt_name');
    const unets = extractComboList(info, 'UNETLoader', 'unet_name');
    const ggufUnets = extractComboList(info, 'UnetLoaderGGUF', 'unet_name');
    const clipSingle = extractComboList(info, 'CLIPLoader', 'clip_name');
    const clipDual1 = extractComboList(info, 'DualCLIPLoader', 'clip_name1');
    const clipDual2 = extractComboList(info, 'DualCLIPLoader', 'clip_name2');
    const clips = Array.from(new Set([...clipSingle, ...clipDual1, ...clipDual2]));
    const ggufClips = Array.from(
      new Set([
        ...extractComboList(info, 'CLIPLoaderGGUF', 'clip_name'),
        ...extractComboList(info, 'DualCLIPLoaderGGUF', 'clip_name1'),
        ...extractComboList(info, 'DualCLIPLoaderGGUF', 'clip_name2'),
      ]),
    );
    const clipTypes = Array.from(
      new Set([
        ...extractComboList(info, 'CLIPLoader', 'type'),
        ...extractComboList(info, 'DualCLIPLoader', 'type'),
        ...extractComboList(info, 'CLIPLoaderGGUF', 'type'),
      ]),
    );
    const allDiffusionUnets = [...unets, ...ggufUnets];
    const hasGgufLoader = nodeNames.has('UnetLoaderGGUF');
    const hasGgufClipLoader = nodeNames.has('CLIPLoaderGGUF') || nodeNames.has('DualCLIPLoaderGGUF');
    const hasDualClipLoader = nodeNames.has('DualCLIPLoader') || nodeNames.has('DualCLIPLoaderGGUF');
    const hasFluxGuidance = nodeNames.has('FluxGuidance');
    const hasAuraFlowShift = nodeNames.has('ModelSamplingAuraFlow');
    const hasQwenImageEdit =
      nodeNames.has('TextEncodeQwenImageEdit') || nodeNames.has('TextEncodeQwenImageEditPlus');
    const hasQwenImageSupport =
      clipTypes.includes('qwen_image') ||
      hasQwenImageEdit ||
      allDiffusionUnets.some((u) => /qwen[-_ ]?image/i.test(u));
    const hasFluxSupport =
      clipTypes.includes('flux') ||
      hasFluxGuidance ||
      allDiffusionUnets.some((u) => /flux/i.test(u));
    const hasSd35Support =
      clipTypes.includes('sd3') ||
      allDiffusionUnets.some((u) => /sd3/i.test(u));

    const hasCombinedWanCkpt = checkpoints.some((c) => /\bwan/i.test(c));

    return {
      checkpoints,
      unets,
      ggufUnets,
      clips,
      ggufClips,
      clipTypes,
      vaes: extractComboList(info, 'VAELoader', 'vae_name'),
      loras: extractComboList(info, 'LoraLoader', 'lora_name'),
      controlnets: extractComboList(info, 'ControlNetLoader', 'control_net_name'),
      upscalers: extractComboList(info, 'UpscaleModelLoader', 'model_name'),
      samplers: extractComboList(info, 'KSampler', 'sampler_name'),
      schedulers: extractComboList(info, 'KSampler', 'scheduler'),
      hasGgufLoader,
      hasGgufClipLoader,
      hasDualClipLoader,
      hasFluxGuidance,
      hasAuraFlowShift,
      hasQwenImageEdit,
      hasQwenImageSupport,
      hasFluxSupport,
      hasSd35Support,
      hasVhsVideoCombine: nodeNames.has('VHS_VideoCombine'),
      hasLtxVideo: nodeNames.has('EmptyLTXVLatentVideo') || nodeNames.has('LTXVImgToVideo'),
      // Gate Wan on a compatible combined checkpoint aligned with CheckpointLoaderSimple
      hasWanVideo: (nodeNames.has('WanImageToVideo') || nodeNames.has('EmptyHunyuanLatentVideo')) && hasCombinedWanCkpt,
      hasAnimateDiff: nodeNames.has('ADE_AnimateDiffLoaderWithContext') || nodeNames.has('ADE_UseEvolvedSampling'),
      rembgNodeClass,
    };
  }

  /**
   * Check whether ANY HTTP server/proxy is already listening on a loopback ComfyUI
   * endpoint (including proxies that redirect `/system_stats` with 3xx or restrict
   * it with 401/403/404/405), without following redirects. Returns false only when
   * the connection fails (e.g. ECONNREFUSED).
   */
  private async isLoopbackEndpointListening(cfg: ComfyUIConfig): Promise<boolean> {
    try {
      const res = await this.safeFetch(cfg, '/system_stats', {}, 3_000, true);
      return res.status > 0;
    } catch {
      return false;
    }
  }

  private async ensureLocalComfyReadyIfNeeded(
    cfg: ComfyUIConfig,
    opts: { signal?: AbortSignal; onStatus?: (message: string) => void; allowAutoStart?: boolean } = {},
  ): Promise<void> {
    if (opts.allowAutoStart === false) return;
    if (!isLoopbackComfyUrl(cfg.baseUrl)) return;
    if (cfg.autoStartLocal === false) return;
    const localDir = cfg.localComfyDir?.trim();
    if (!localDir) return;
    const resolvedDir = path.resolve(localDir);
    const mainPy = path.join(resolvedDir, 'main.py');
    if (!fs.existsSync(mainPy)) return;

    // If a server or loopback proxy is already listening on this endpoint (even one
    // redirecting or restricting `/system_stats`), use it directly instead of trying
    // to spawn a conflicting local ComfyUI process on the same port.
    if (await this.isLoopbackEndpointListening(cfg)) {
      return;
    }

    // Refuse automatic execution if the local ComfyUI directory or interpreter has
    // unsafe POSIX ownership or group/world-write permissions.
    if (!isTrustedLocalComfyTree(resolvedDir, cfg.localPythonPath)) {
      throw new Error(
        `Refused to auto-start local ComfyUI at "${resolvedDir}": directory or Python interpreter has unsafe ownership or group/world-write permissions`,
      );
    }

    const ready = await localComfyProcess.ensureReady(
      async () => (await this.health(cfg)).online,
      {
        signal: opts.signal,
        onStatus: opts.onStatus,
        customDir: resolvedDir,
        customPython: cfg.localPythonPath,
        baseUrl: cfg.baseUrl,
      },
    );
    if (!ready.ok) {
      throw new Error(ready.error);
    }
  }

  /**
   * Ensure a configured local loopback ComfyUI instance is started and healthy
   * before workflows that inspect inventory (`comfyui_generate_image` /
   * `comfyui_generate_video`) run. Does nothing for remote servers or when
   * `autoStartLocal` / `allowAutoStart` is disabled.
   */
  public async ensureLocalComfyReady(
    opts: {
      configOverride?: ComfyUIConfig;
      signal?: AbortSignal;
      onStatus?: (message: string) => void;
      allowAutoStart?: boolean;
    } = {},
  ): Promise<void> {
    const cfg = this.resolveConfig(opts.configOverride);
    await this.ensureLocalComfyReadyIfNeeded(cfg, {
      signal: opts.signal,
      onStatus: opts.onStatus,
      allowAutoStart: opts.allowAutoStart,
    });
  }

  public async uploadImageBuffer(
    buffer: Buffer,
    filename: string,
    configOverride?: ComfyUIConfig,
    opts: { allowAutoStart?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ name: string; subfolder: string; type: string }> {
    if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
      throw new Error(`Uploaded image must be between 1 byte and ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB`);
    }
    const cfg = this.resolveConfig(configOverride);
    await this.ensureLocalComfyReadyIfNeeded(cfg, {
      allowAutoStart: opts.allowAutoStart,
      signal: opts.signal,
    });
    if (opts.signal?.aborted) {
      throw new Error('ComfyUI image upload cancelled');
    }
    const cleaned = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_') || 'vibe_upload.png';
    const ext = path.extname(cleaned) || '.png';
    const stem = path.basename(cleaned, ext).slice(0, 64) || 'vibe_upload';
    // Assign a unique remote filename per upload so distinct workflow inputs (e.g., img2img source
    // and ControlNet guide with identical basenames) never overwrite each other on the server.
    const uniqueName = `${stem}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    const form = new FormData();
    const blob = new Blob([new Uint8Array(buffer)], { type: 'image/png' });
    form.append('image', blob, uniqueName);
    form.append('overwrite', 'false');

    return this.fetchJson<{ name: string; subfolder: string; type: string }>(
      cfg,
      '/upload/image',
      { method: 'POST', body: form, signal: opts.signal },
      30_000,
    );
  }

  public async uploadWorkspaceImage(
    filePath: string,
    workspaceRoot: string,
    configOverride?: ComfyUIConfig,
    opts: { allowAutoStart?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ name: string; subfolder: string; type: string }> {
    const resolved = path.resolve(workspaceRoot, filePath);
    const realRoot = realpathOfTarget(path.resolve(workspaceRoot));
    const realTarget = realpathOfTarget(resolved);
    if (!isStrictlyInsideDir(realTarget, realRoot) || !isPathAllowed(realTarget, { cwd: workspaceRoot }, 'read')) {
      throw new Error(`Image upload blocked: path is outside workspace (${filePath})`);
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) {
      throw new Error('Upload target is not a regular file');
    }
    if (stat.size > MAX_UPLOAD_BYTES) {
      throw new Error(`Image exceeds maximum upload size (${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB)`);
    }
    const buf = fs.readFileSync(realTarget);
    return this.uploadImageBuffer(buf, path.basename(realTarget), configOverride, opts);
  }

  public async interrupt(configOverride?: ComfyUIConfig, promptId?: string): Promise<boolean> {
    try {
      const cfg = this.resolveConfig(configOverride);
      const init: RequestInit = promptId
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt_id: promptId }),
          }
        : { method: 'POST' };
      const res = await this.safeFetch(cfg, '/interrupt', init, 5_000);
      return res.ok;
    } catch {
      return false;
    }
  }

  private async cancelPromptOnServer(cfg: ComfyUIConfig, promptId: string): Promise<boolean> {
    let confirmed = false;
    // Remove from pending queue if queued
    try {
      const qRes = await this.safeFetch(
        cfg,
        '/queue',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ delete: [promptId] }),
        },
        5_000,
      );
      if (qRes.ok) confirmed = true;
    } catch {
      // ignore
    }
    // Prompt-scoped interrupt only (never fall back to bodyless global interrupt)
    const intOk = await this.interrupt(cfg, promptId);
    return confirmed || intOk;
  }

  public async freeVram(unloadModels = true, configOverride?: ComfyUIConfig): Promise<boolean> {
    try {
      const cfg = this.resolveConfig(configOverride);
      const res = await this.safeFetch(
        cfg,
        '/free',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ unload_models: unloadModels, free_memory: true }),
        },
        8_000,
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Best-effort VRAM handoff: when ComfyUI runs on loopback AND a local loopback
   * Ollama instance has resident models, unload them (`keep_alive: 0`) so ComfyUI
   * can claim GPU memory cleanly. Strictly skipped whenever ComfyUI or Ollama is
   * non-loopback (multi-device / LAN / Colab setups never affect each other).
   */
  public async unloadSameHostOllamaModels(
    comfyBaseUrl: string,
    ollamaBaseUrlOverride?: string,
  ): Promise<{ unloaded: string[]; skippedReason?: string }> {
    if (!isLoopbackComfyUrl(comfyBaseUrl)) {
      return { unloaded: [], skippedReason: 'remote-comfyui' };
    }
    const rawOllamaUrl = (ollamaBaseUrlOverride || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').trim();
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawOllamaUrl) ? rawOllamaUrl : `http://${rawOllamaUrl}`;
    if (!isLoopbackComfyUrl(withScheme)) {
      return { unloaded: [], skippedReason: 'remote-ollama' };
    }
    const base = withScheme.replace(/\/+$/, '');
    const unloaded: string[] = [];
    try {
      const psRes = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(2_500) });
      if (!psRes.ok) return { unloaded };
      const data = (await psRes.json()) as { models?: Array<{ name?: string; model?: string }> };
      const models = Array.isArray(data.models) ? data.models : [];
      for (const m of models) {
        const modelName = (m?.name || m?.model || '').trim();
        if (!modelName) continue;
        try {
          const res = await fetch(`${base}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: modelName, keep_alive: 0 }),
            signal: AbortSignal.timeout(3_000),
          });
          if (res.ok) unloaded.push(modelName);
        } catch {
          // best-effort per model
        }
      }
    } catch {
      // Ollama not running locally — nothing to unload
    }
    return { unloaded };
  }

  public async cancelJob(jobId: string): Promise<boolean> {
    const job = this.activeJobs.get(jobId);
    if (!job) return false;
    job.abortCtrl.abort();
    if (job.promptId) {
      return this.cancelPromptOnServer(job.cfg, job.promptId);
    }
    // Not yet accepted by ComfyUI: aborting the local controller prevents submission
    return true;
  }

  private async reconcileTimedOutSubmission(cfg: ComfyUIConfig, clientId: string): Promise<void> {
    try {
      const queue = await this.fetchJson<{
        queue_running?: unknown[];
        queue_pending?: unknown[];
      }>(cfg, '/queue', {}, 5_000);
      const allEntries = [
        ...(Array.isArray(queue.queue_running) ? queue.queue_running : []),
        ...(Array.isArray(queue.queue_pending) ? queue.queue_pending : []),
      ];
      for (const entry of allEntries) {
        if (!Array.isArray(entry)) continue;
        const promptId = typeof entry[1] === 'string' ? entry[1] : null;
        const extra = entry[3] as { client_id?: string } | undefined;
        if (promptId && extra?.client_id === clientId) {
          await this.cancelPromptOnServer(cfg, promptId);
        }
      }
    } catch {
      // best-effort reconciliation
    }
  }

  public async runWorkflow(
    graph: ComfyPromptGraph,
    options: RunComfyWorkflowOptions,
  ): Promise<RunComfyWorkflowResult | RunComfyWorkflowError> {
    const jobId = options.jobId || `comfy_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const label = options.label || 'ComfyUI Generation';

    let cfg: ComfyUIConfig;
    try {
      cfg = this.resolveConfig(options.configOverride);
    } catch (err) {
      return { ok: false, jobId, error: err instanceof Error ? err.message : String(err) };
    }

    const realRoot = realpathOfTarget(path.resolve(options.workspaceRoot));
    const outputRelDir = sanitizeRelativeOutputDir(options.outputSubdir ?? cfg.outputDir);
    const outAbsDir = path.resolve(realRoot, outputRelDir);
    const realOutCandidate = realpathOfTarget(outAbsDir);
    if (!isStrictlyInsideDir(realOutCandidate, realRoot) || !isPathAllowed(realOutCandidate, { cwd: realRoot }, 'write')) {
      return { ok: false, jobId, error: `Output directory is outside workspace boundary: ${outputRelDir}` };
    }

    const abortCtrl = new AbortController();
    const jobState: ActiveComfyJob = { abortCtrl, cfg };
    this.activeJobs.set(jobId, jobState);
    this.setJobStatus({ jobId, status: 'running', updatedAt: Date.now() });
    const onExternalAbort = () => abortCtrl.abort();
    if (options.signal) {
      if (options.signal.aborted) abortCtrl.abort();
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const unregisterBg = backgroundActivityRegistry.register({
      id: jobId,
      kind: 'media-generation',
      label,
      detail: 'Waiting for GPU…',
      cancel: async () => {
        abortCtrl.abort();
        if (jobState.promptId) {
          await this.cancelPromptOnServer(cfg, jobState.promptId);
        }
      },
    });

    const isLocal = isLoopbackComfyUrl(cfg.baseUrl);
    let gpuPermit: { release: () => void } | null = null;
    let wsPromise: Promise<{ waitForPromptDone: (promptId: string) => Promise<void>; close: () => void }> | null = null;
    let promptTimedOutClientId: string | null = null;
    const emit = (ev: Omit<ComfyJobProgressEvent, 'jobId'>) => {
      options.onProgress?.({ jobId, ...ev });
    };

    try {
      if (isLocal) {
        gpuPermit = await localInferenceScheduler.acquire({
          slotId: jobId,
          provider: 'comfyui',
          model: label,
          signal: abortCtrl.signal,
        });
      }

      if (abortCtrl.signal.aborted) {
        emit({ status: 'cancelled', message: 'Cancelled before queueing' });
        this.setJobStatus({ jobId, status: 'cancelled', error: 'Cancelled', updatedAt: Date.now() });
        return { ok: false, jobId, error: 'Cancelled', cancelled: true };
      }

      if (isLocal && cfg.unloadOllamaOnLocalRun) {
        emit({ status: 'queued', message: 'Releasing local Ollama VRAM…' });
        await this.unloadSameHostOllamaModels(cfg.baseUrl);
      }

      if (isLocal) {
        await this.ensureLocalComfyReadyIfNeeded(cfg, {
          signal: abortCtrl.signal,
          allowAutoStart: options.allowAutoStart,
          onStatus: (message) => {
            emit({ status: 'queued', message });
            backgroundActivityRegistry.update(jobId, { detail: message });
          },
        });
      }

      const clientId = crypto.randomUUID();
      jobState.clientId = clientId;
      emit({ status: 'queued', message: 'Submitting workflow to ComfyUI…' });
      backgroundActivityRegistry.update(jobId, { detail: 'Submitting workflow…' });

      // Connect WS before POST /prompt so fast nodes don't complete before listener attaches.
      // Cleanup is owned by the outer finally block even if /prompt fails.
      wsPromise = this.openProgressSocket(cfg, clientId, jobId, abortCtrl.signal, emit);

      let queued: { prompt_id?: string; node_errors?: Record<string, unknown> };
      try {
        queued = await this.fetchJson<{ prompt_id?: string; node_errors?: Record<string, unknown> }>(
          cfg,
          '/prompt',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt: graph, client_id: clientId }),
            signal: abortCtrl.signal,
          },
          30_000,
        );
      } catch (submitErr) {
        if (!abortCtrl.signal.aborted) {
          promptTimedOutClientId = clientId;
        }
        throw submitErr;
      }

      if (!queued.prompt_id) {
        const nodeErrs = queued.node_errors ? JSON.stringify(queued.node_errors).slice(0, 300) : 'Missing prompt_id';
        throw new Error(`ComfyUI rejected workflow: ${nodeErrs}`);
      }

      const promptId = queued.prompt_id;
      jobState.promptId = promptId;
      this.setJobStatus({ jobId, status: 'running', promptId, updatedAt: Date.now() });
      emit({ status: 'running', percent: 0, message: `Queued (${promptId.slice(0, 8)})` });
      backgroundActivityRegistry.update(jobId, { detail: 'Running ComfyUI graph…' });

      await this.waitForCompletion(cfg, promptId, wsPromise, options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS, abortCtrl.signal);

      if (abortCtrl.signal.aborted) {
        emit({ status: 'cancelled', message: 'Cancelled' });
        this.setJobStatus({ jobId, status: 'cancelled', promptId, error: 'Cancelled', updatedAt: Date.now() });
        return { ok: false, jobId, error: 'Cancelled', cancelled: true };
      }

      emit({ status: 'downloading', percent: 99, message: 'Downloading outputs…' });
      backgroundActivityRegistry.update(jobId, { detail: 'Saving outputs to workspace…' });

      const outputs = await this.downloadPromptOutputs(cfg, promptId, realRoot, outputRelDir, abortCtrl.signal);
      this.setJobStatus({ jobId, status: 'completed', promptId, outputs, updatedAt: Date.now() });
      emit({ status: 'completed', percent: 100, outputs, message: `Saved ${outputs.length} file(s)` });
      return { ok: true, jobId, promptId, outputs };
    } catch (err) {
      const cancelled = abortCtrl.signal.aborted;
      const msg = cancelled ? 'Cancelled' : redactSecrets(err instanceof Error ? err.message : String(err), { force: true });
      this.setJobStatus({
        jobId,
        status: cancelled ? 'cancelled' : 'failed',
        promptId: jobState.promptId,
        error: msg,
        updatedAt: Date.now(),
      });
      emit({ status: cancelled ? 'cancelled' : 'failed', error: msg });
      return { ok: false, jobId, error: msg, ...(cancelled ? { cancelled: true } : {}) };
    } finally {
      this.activeJobs.delete(jobId);
      if (options.signal) options.signal.removeEventListener('abort', onExternalAbort);
      if (wsPromise) {
        try {
          const handle = await wsPromise;
          handle.close();
        } catch {
          // ignore close errors
        }
      }
      try {
        if (promptTimedOutClientId) {
          await this.reconcileTimedOutSubmission(cfg, promptTimedOutClientId);
        }
        if (gpuPermit && isLocal && cfg.autoFreeVram) {
          await this.freeVram(true, cfg);
        }
      } finally {
        gpuPermit?.release();
        unregisterBg();
      }
    }
  }

  private openProgressSocket(
    cfg: ComfyUIConfig,
    clientId: string,
    jobId: string,
    signal: AbortSignal,
    emit: (ev: Omit<ComfyJobProgressEvent, 'jobId'>) => void,
  ): Promise<{ waitForPromptDone: (promptId: string) => Promise<void>; close: () => void }> {
    const wsUrl = cfg.baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:') + `/ws?clientId=${encodeURIComponent(clientId)}`;
    return new Promise((resolve) => {
      let targetPromptId: string | null = null;
      let doneResolver: (() => void) | null = null;
      let doneRejecter: ((err: Error) => void) | null = null;
      let finished = false;
      let earlyError: Error | null = null;

      let ws: WebSocket | null = null;
      try {
        ws = new WebSocket(wsUrl, {
          headers: buildComfyAuthHeaders(cfg),
          handshakeTimeout: 5_000,
          followRedirects: false,
        });
      } catch {
        // Fallback to HTTP polling if WS cannot initialize
        resolve({ waitForPromptDone: () => Promise.resolve(), close: () => {} });
        return;
      }

      const close = () => {
        try {
          if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
            ws.close();
          }
        } catch {
          // ignore
        }
      };

      const finishOk = () => {
        if (finished) return;
        finished = true;
        doneResolver?.();
      };

      const finishErr = (e: Error) => {
        if (finished) return;
        finished = true;
        earlyError = e;
        doneRejecter?.(e);
      };

      signal.addEventListener('abort', () => {
        close();
        finishErr(new Error('Cancelled'));
      }, { once: true });

      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (buf.length > 8 && buf.readUInt32BE(0) === 1) {
            const fmt = buf.readUInt32BE(4);
            const mime = fmt === 2 ? 'image/png' : 'image/jpeg';
            const previewDataUrl = `data:${mime};base64,${buf.subarray(8).toString('base64')}`;
            emit({ status: 'running', previewDataUrl });
          }
          return;
        }
        try {
          const msg = JSON.parse(data.toString('utf8')) as { type?: string; data?: Record<string, unknown> };
          const d = msg.data ?? {};
          if (msg.type === 'progress') {
            const step = typeof d.value === 'number' ? d.value : undefined;
            const maxSteps = typeof d.max === 'number' ? d.max : undefined;
            const percent = step !== undefined && maxSteps && maxSteps > 0 ? Math.min(98, Math.round((step / maxSteps) * 100)) : undefined;
            emit({ status: 'running', step, maxSteps, percent, node: typeof d.node === 'string' ? d.node : undefined });
            if (percent !== undefined) {
              backgroundActivityRegistry.update(jobId, { detail: `Step ${step}/${maxSteps} (${percent}%)` });
            }
          } else if (msg.type === 'executing') {
            if (d.node === null && (!targetPromptId || d.prompt_id === targetPromptId)) {
              finishOk();
            } else if (typeof d.node === 'string') {
              emit({ status: 'running', node: d.node });
            }
          } else if (msg.type === 'execution_error' && (!targetPromptId || d.prompt_id === targetPromptId)) {
            const errMsg = typeof d.exception_message === 'string' ? d.exception_message : 'ComfyUI execution error';
            finishErr(new Error(errMsg));
          } else if (msg.type === 'execution_interrupted' && (!targetPromptId || d.prompt_id === targetPromptId)) {
            finishErr(new Error('ComfyUI execution interrupted'));
          }
        } catch {
          // Ignore malformed non-JSON frame
        }
      });

      ws.on('error', () => {
        // Let HTTP history polling handle completion cleanly if WS drops
        finishOk();
      });

      const handle = {
        waitForPromptDone: (promptId: string) => {
          targetPromptId = promptId;
          if (earlyError) return Promise.reject(earlyError);
          if (finished) return Promise.resolve();
          return new Promise<void>((res, rej) => {
            doneResolver = res;
            doneRejecter = rej;
          });
        },
        close,
      };

      const openTimer = setTimeout(() => resolve(handle), 1_500);
      ws.once('open', () => {
        clearTimeout(openTimer);
        resolve(handle);
      });
      ws.once('error', () => {
        clearTimeout(openTimer);
        resolve(handle);
      });
    });
  }

  private async waitForCompletion(
    cfg: ComfyUIConfig,
    promptId: string,
    wsPromise: Promise<{ waitForPromptDone: (promptId: string) => Promise<void>; close: () => void }>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const wsHandle = await wsPromise;
    const deadline = Date.now() + timeoutMs;
    const doneCtrl = new AbortController();
    const raceSignal = AbortSignal.any([signal, doneCtrl.signal]);

    const abortableSleep = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        if (raceSignal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => {
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(() => {
          raceSignal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        raceSignal.addEventListener('abort', onAbort, { once: true });
      });

    const pollUntilHistoryReady = async (): Promise<void> => {
      while (Date.now() < deadline) {
        if (raceSignal.aborted) {
          if (signal.aborted) throw new Error('Cancelled');
          return;
        }
        const history = await this.fetchJson<Record<string, { status?: { status_str?: string; completed?: boolean }; outputs?: Record<string, unknown> }>>(
          cfg,
          `/history/${encodeURIComponent(promptId)}`,
          { signal: raceSignal },
          10_000,
        ).catch(() => ({} as Record<string, { status?: { status_str?: string; completed?: boolean }; outputs?: Record<string, unknown> }>));

        if (raceSignal.aborted) {
          if (signal.aborted) throw new Error('Cancelled');
          return;
        }
        const entry = history[promptId];
        if (entry) {
          if (entry.status?.status_str === 'error') {
            throw new Error('ComfyUI workflow failed during execution');
          }
          if (entry.outputs && Object.keys(entry.outputs).length > 0) {
            return;
          }
          if (entry.status?.completed) {
            return;
          }
        }
        await abortableSleep(1_000);
      }
      if (raceSignal.aborted && !signal.aborted) return;
      throw new Error(`ComfyUI job timed out after ${Math.round(timeoutMs / 1000)}s`);
    };

    try {
      await Promise.race([
        wsHandle.waitForPromptDone(promptId).then(() => pollUntilHistoryReady()),
        pollUntilHistoryReady(),
      ]);
    } finally {
      doneCtrl.abort();
      wsHandle.close();
    }
  }

  private async downloadPromptOutputs(
    cfg: ComfyUIConfig,
    promptId: string,
    workspaceRoot: string,
    outputRelDir: string,
    signal: AbortSignal,
  ): Promise<ComfySavedOutput[]> {
    const history = await this.fetchJson<
      Record<
        string,
        {
          outputs?: Record<
            string,
            {
              images?: Array<{ filename: string; subfolder?: string; type?: string }>;
              gifs?: Array<{ filename: string; subfolder?: string; type?: string }>;
              videos?: Array<{ filename: string; subfolder?: string; type?: string }>;
            }
          >;
        }
      >
    >(cfg, `/history/${encodeURIComponent(promptId)}`, { signal }, 15_000);

    const entry = history[promptId];
    if (!entry?.outputs) {
      throw new Error('ComfyUI completed without returning any outputs');
    }

    const artifacts: Array<{ filename: string; subfolder: string; type: string }> = [];
    for (const nodeOut of Object.values(entry.outputs)) {
      const lists = [nodeOut.images, nodeOut.gifs, nodeOut.videos];
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (!item || typeof item.filename !== 'string') continue;
          const subfolder = typeof item.subfolder === 'string' ? item.subfolder : '';
          const type = typeof item.type === 'string' ? item.type : 'output';
          if (
            !isSafeComfyArtifactComponent(item.filename, false) ||
            !isSafeComfyArtifactComponent(subfolder, true) ||
            !['output', 'temp', 'input'].includes(type)
          ) {
            throw new Error(`Refused unsafe ComfyUI output artifact descriptor: ${item.filename}`);
          }
          artifacts.push({ filename: item.filename, subfolder, type });
        }
      }
    }

    if (artifacts.length === 0) {
      throw new Error('ComfyUI workflow finished with zero image or video artifacts');
    }

    // Strict canonical workspace containment BEFORE and AFTER directory creation
    const realRoot = realpathOfTarget(path.resolve(workspaceRoot));
    const outDirAbs = path.resolve(realRoot, outputRelDir);
    const preRealOutDir = realpathOfTarget(outDirAbs);
    if (!isStrictlyInsideDir(preRealOutDir, realRoot)) {
      throw new Error(`Refused write: output directory escapes workspace (${outputRelDir})`);
    }
    fs.mkdirSync(outDirAbs, { recursive: true });
    const realOutDir = realpathOfTarget(outDirAbs);
    if (!isStrictlyInsideDir(realOutDir, realRoot)) {
      throw new Error(`Refused write: canonical output directory escapes workspace (${outputRelDir})`);
    }

    const saved: ComfySavedOutput[] = [];

    for (const art of artifacts) {
      const qs = new URLSearchParams({
        filename: art.filename,
        subfolder: art.subfolder,
        type: art.type,
      });

      const dlAbort = new AbortController();
      const dlTimer = setTimeout(() => dlAbort.abort(), DOWNLOAD_TIMEOUT_MS);
      const dlSignal = AbortSignal.any([signal, dlAbort.signal]);

      const safeBase = path.basename(art.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
      const ext = path.extname(safeBase) || '.png';
      const stem = path.basename(safeBase, ext);
      let destPath = path.join(realOutDir, safeBase);
      let counter = 1;
      while (fs.existsSync(destPath)) {
        destPath = path.join(realOutDir, `${stem}_${counter}${ext}`);
        counter++;
      }

      const realDest = realpathOfTarget(destPath);
      if (!isStrictlyInsideDir(realDest, realOutDir) || !isStrictlyInsideDir(realDest, realRoot)) {
        clearTimeout(dlTimer);
        throw new Error(`Refused write outside workspace output directory: ${destPath}`);
      }
      if (!isPathAllowed(realDest, { cwd: realRoot }, 'write')) {
        clearTimeout(dlTimer);
        throw new Error(`Refused write outside workspace: ${destPath}`);
      }

      const tmpDest = path.join(realOutDir, `.${stem}_${process.pid}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.part`);
      let totalBytes = 0;

      try {
        const res = await fetch(`${cfg.baseUrl}/view?${qs.toString()}`, {
          headers: buildComfyAuthHeaders(cfg),
          redirect: 'manual',
          signal: dlSignal,
        });
        if (res.status >= 300 && res.status < 400) {
          throw new Error(`ComfyUI artifact download was redirected (HTTP ${res.status}); redirects are blocked`);
        }
        if (!res.ok) {
          throw new Error(`Failed to download ComfyUI artifact ${art.filename} (HTTP ${res.status})`);
        }

        const contentLen = Number(res.headers.get('content-length') || '0');
        if (contentLen > MAX_DOWNLOAD_BYTES) {
          throw new Error(`ComfyUI artifact ${art.filename} exceeds maximum allowed 250 MB size`);
        }

        // Stream chunks directly to temp file while enforcing the 250 MB cap incrementally
        const fh = await fs.promises.open(
          tmpDest,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o600,
        );
        try {
          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                  totalBytes += value.byteLength;
                  if (totalBytes > MAX_DOWNLOAD_BYTES) {
                    await reader.cancel().catch(() => {});
                    throw new Error(`ComfyUI artifact ${art.filename} exceeds maximum allowed 250 MB size`);
                  }
                  await fh.write(value);
                }
              }
            } finally {
              reader.releaseLock();
            }
          } else {
            const arrayBuf = await res.arrayBuffer();
            totalBytes = arrayBuf.byteLength;
            if (totalBytes > MAX_DOWNLOAD_BYTES) {
              throw new Error(`ComfyUI artifact ${art.filename} exceeds maximum allowed 250 MB size`);
            }
            await fh.write(Buffer.from(arrayBuf));
          }
        } finally {
          await fh.close();
        }

        // Publish atomically only after bounded download succeeds
        await fs.promises.rename(tmpDest, destPath);
      } catch (err) {
        try {
          if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      } finally {
        clearTimeout(dlTimer);
      }

      const { mediaType, mimeType } = classifyOutputMedia(destPath);
      saved.push({
        filePath: destPath,
        relativePath: path.relative(realRoot, destPath).replace(/\\/g, '/'),
        filename: path.basename(destPath),
        mediaType,
        mimeType,
        sizeBytes: totalBytes,
      });
    }

    return saved;
  }
}

export const comfyUIClient = new ComfyUIClient();
