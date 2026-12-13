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
  loadComfyUIConfig,
  sanitizeRelativeOutputDir,
  validateComfyEndpointUrl,
  type ComfyUIConfig,
} from './comfyui-config';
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
  vaes: string[];
  loras: string[];
  controlnets: string[];
  upscalers: string[];
  samplers: string[];
  schedulers: string[];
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

/**
 * Pure-Node PNG `tEXt` chunk reader for ComfyUI embedded metadata (`prompt`, `workflow`).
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

      const stat = fs.fstatSync(fd);
      const maxRead = Math.min(stat.size, 8 * 1024 * 1024);
      const buf = Buffer.alloc(maxRead);
      fs.readSync(fd, buf, 0, maxRead, 0);

      let offset = 8;
      const result: { prompt?: Record<string, unknown>; workflow?: Record<string, unknown> } = {};
      while (offset + 12 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + len;
        if (dataEnd > buf.length) break;

        if (type === 'tEXt') {
          const nul = buf.indexOf(0, dataStart);
          if (nul > dataStart && nul < dataEnd) {
            const key = buf.subarray(dataStart, nul).toString('latin1');
            if (key === 'prompt' || key === 'workflow') {
              const text = buf.subarray(nul + 1, dataEnd).toString('utf8');
              try {
                const parsed = JSON.parse(text) as Record<string, unknown>;
                if (key === 'prompt') result.prompt = parsed;
                else result.workflow = parsed;
              } catch {
                // Ignore non-JSON chunk
              }
            }
          }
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

export class ComfyUIClient {
  private readonly activeJobs = new Map<string, AbortController>();

  private resolveConfig(override?: ComfyUIConfig): ComfyUIConfig {
    const cfg = override ?? loadComfyUIConfig();
    const check = validateComfyEndpointUrl(cfg.baseUrl, { allowLanHttp: cfg.allowLanHttp });
    if (!check.ok) {
      throw new Error(check.error);
    }
    return { ...cfg, baseUrl: check.url };
  }

  private async fetchJson<T>(
    cfg: ComfyUIConfig,
    endpointPath: string,
    init: RequestInit = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const mergedSignal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    try {
      const res = await fetch(`${cfg.baseUrl}${endpointPath}`, {
        ...init,
        signal: mergedSignal,
        headers: {
          ...buildComfyAuthHeaders(cfg),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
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
    } finally {
      clearTimeout(timer);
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

    return {
      checkpoints: extractComboList(info, 'CheckpointLoaderSimple', 'ckpt_name'),
      unets: extractComboList(info, 'UNETLoader', 'unet_name'),
      vaes: extractComboList(info, 'VAELoader', 'vae_name'),
      loras: extractComboList(info, 'LoraLoader', 'lora_name'),
      controlnets: extractComboList(info, 'ControlNetLoader', 'control_net_name'),
      upscalers: extractComboList(info, 'UpscaleModelLoader', 'model_name'),
      samplers: extractComboList(info, 'KSampler', 'sampler_name'),
      schedulers: extractComboList(info, 'KSampler', 'scheduler'),
      hasVhsVideoCombine: nodeNames.has('VHS_VideoCombine'),
      hasLtxVideo: nodeNames.has('EmptyLTXVLatentVideo') || nodeNames.has('LTXVImgToVideo'),
      hasWanVideo: nodeNames.has('WanImageToVideo') || nodeNames.has('EmptyHunyuanLatentVideo'),
      hasAnimateDiff: nodeNames.has('ADE_AnimateDiffLoaderWithContext') || nodeNames.has('ADE_UseEvolvedSampling'),
      rembgNodeClass,
    };
  }

  public async uploadImageBuffer(
    buffer: Buffer,
    filename: string,
    configOverride?: ComfyUIConfig,
  ): Promise<{ name: string; subfolder: string; type: string }> {
    if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
      throw new Error(`Uploaded image must be between 1 byte and ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB`);
    }
    const cfg = this.resolveConfig(configOverride);
    const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_') || `vibe_upload_${Date.now()}.png`;
    const form = new FormData();
    const blob = new Blob([new Uint8Array(buffer)], { type: 'image/png' });
    form.append('image', blob, safeName);
    form.append('overwrite', 'true');

    return this.fetchJson<{ name: string; subfolder: string; type: string }>(
      cfg,
      '/upload/image',
      { method: 'POST', body: form },
      30_000,
    );
  }

  public async uploadWorkspaceImage(
    filePath: string,
    workspaceRoot: string,
    configOverride?: ComfyUIConfig,
  ): Promise<{ name: string; subfolder: string; type: string }> {
    const resolved = path.resolve(workspaceRoot, filePath);
    const realRoot = realpathOfTarget(path.resolve(workspaceRoot));
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    const realTarget = realpathOfTarget(resolved);
    const insideWorkspace = realTarget === realRoot || realTarget.startsWith(rootPrefix);
    if (!insideWorkspace || !isPathAllowed(realTarget, { cwd: workspaceRoot }, 'read')) {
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
    return this.uploadImageBuffer(buf, path.basename(realTarget), configOverride);
  }

  public async interrupt(configOverride?: ComfyUIConfig): Promise<boolean> {
    try {
      const cfg = this.resolveConfig(configOverride);
      await fetch(`${cfg.baseUrl}/interrupt`, {
        method: 'POST',
        headers: buildComfyAuthHeaders(cfg),
        signal: AbortSignal.timeout(5_000),
      });
      return true;
    } catch {
      return false;
    }
  }

  public async freeVram(unloadModels = true, configOverride?: ComfyUIConfig): Promise<boolean> {
    try {
      const cfg = this.resolveConfig(configOverride);
      const res = await fetch(`${cfg.baseUrl}/free`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildComfyAuthHeaders(cfg),
        },
        body: JSON.stringify({ unload_models: unloadModels, free_memory: true }),
        signal: AbortSignal.timeout(8_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  public cancelJob(jobId: string): boolean {
    const ctrl = this.activeJobs.get(jobId);
    if (!ctrl) return false;
    ctrl.abort();
    void this.interrupt();
    return true;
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

    const outputRelDir = sanitizeRelativeOutputDir(options.outputSubdir ?? cfg.outputDir);
    const outAbsDir = path.resolve(options.workspaceRoot, outputRelDir);
    if (!isPathAllowed(outAbsDir, { cwd: options.workspaceRoot }, 'write')) {
      return { ok: false, jobId, error: `Output directory is outside workspace boundary: ${outputRelDir}` };
    }

    const abortCtrl = new AbortController();
    this.activeJobs.set(jobId, abortCtrl);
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
      cancel: () => {
        abortCtrl.abort();
        void this.interrupt(cfg);
      },
    });

    const isLocal = isLoopbackComfyUrl(cfg.baseUrl);
    let gpuPermit: { release: () => void } | null = null;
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
        return { ok: false, jobId, error: 'Cancelled', cancelled: true };
      }

      const clientId = crypto.randomUUID();
      emit({ status: 'queued', message: 'Submitting workflow to ComfyUI…' });
      backgroundActivityRegistry.update(jobId, { detail: 'Submitting workflow…' });

      // Connect WS before POST /prompt so fast nodes don't complete before listener attaches
      const wsPromise = this.openProgressSocket(cfg, clientId, jobId, abortCtrl.signal, emit);

      const queued = await this.fetchJson<{ prompt_id?: string; node_errors?: Record<string, unknown> }>(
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

      if (!queued.prompt_id) {
        const nodeErrs = queued.node_errors ? JSON.stringify(queued.node_errors).slice(0, 300) : 'Missing prompt_id';
        throw new Error(`ComfyUI rejected workflow: ${nodeErrs}`);
      }

      const promptId = queued.prompt_id;
      emit({ status: 'running', percent: 0, message: `Queued (${promptId.slice(0, 8)})` });
      backgroundActivityRegistry.update(jobId, { detail: 'Running ComfyUI graph…' });

      await this.waitForCompletion(cfg, promptId, wsPromise, options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS, abortCtrl.signal);

      if (abortCtrl.signal.aborted) {
        emit({ status: 'cancelled', message: 'Cancelled' });
        return { ok: false, jobId, error: 'Cancelled', cancelled: true };
      }

      emit({ status: 'downloading', percent: 99, message: 'Downloading outputs…' });
      backgroundActivityRegistry.update(jobId, { detail: 'Saving outputs to workspace…' });

      const outputs = await this.downloadPromptOutputs(cfg, promptId, options.workspaceRoot, outputRelDir, abortCtrl.signal);
      emit({ status: 'completed', percent: 100, outputs, message: `Saved ${outputs.length} file(s)` });
      return { ok: true, jobId, promptId, outputs };
    } catch (err) {
      const cancelled = abortCtrl.signal.aborted;
      const msg = cancelled ? 'Cancelled' : redactSecrets(err instanceof Error ? err.message : String(err), { force: true });
      emit({ status: cancelled ? 'cancelled' : 'failed', error: msg });
      return { ok: false, jobId, error: msg, ...(cancelled ? { cancelled: true } : {}) };
    } finally {
      this.activeJobs.delete(jobId);
      if (options.signal) options.signal.removeEventListener('abort', onExternalAbort);
      try {
        if (isLocal && cfg.autoFreeVram) {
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
          // ComfyUI binary preview format: 4-byte event type (1=PREVIEW_IMAGE), 4-byte format (1=JPEG, 2=PNG)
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

      ws.once('open', () => resolve(handle));
      // Don't block submission if WS takes >1.5s to open
      setTimeout(() => resolve(handle), 1_500);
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

    const pollUntilHistoryReady = async (): Promise<void> => {
      while (Date.now() < deadline) {
        if (signal.aborted) throw new Error('Cancelled');
        const history = await this.fetchJson<Record<string, { status?: { status_str?: string; completed?: boolean }; outputs?: Record<string, unknown> }>>(
          cfg,
          `/history/${encodeURIComponent(promptId)}`,
          { signal },
          10_000,
        ).catch(() => ({} as Record<string, { status?: { status_str?: string; completed?: boolean }; outputs?: Record<string, unknown> }>));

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
        await new Promise((r) => setTimeout(r, 1_000));
      }
      throw new Error(`ComfyUI job timed out after ${Math.round(timeoutMs / 1000)}s`);
    };

    try {
      await Promise.race([
        wsHandle.waitForPromptDone(promptId).then(() => pollUntilHistoryReady()),
        pollUntilHistoryReady(),
      ]);
    } finally {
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

    const outDirAbs = path.resolve(workspaceRoot, outputRelDir);
    fs.mkdirSync(outDirAbs, { recursive: true });
    const realOutDir = realpathOfTarget(outDirAbs);
    const saved: ComfySavedOutput[] = [];

    for (const art of artifacts) {
      const qs = new URLSearchParams({
        filename: art.filename,
        subfolder: art.subfolder,
        type: art.type,
      });
      const res = await fetch(`${cfg.baseUrl}/view?${qs.toString()}`, {
        headers: buildComfyAuthHeaders(cfg),
        signal,
      });
      if (!res.ok) {
        throw new Error(`Failed to download ComfyUI artifact ${art.filename} (HTTP ${res.status})`);
      }

      const contentLen = Number(res.headers.get('content-length') || '0');
      if (contentLen > MAX_DOWNLOAD_BYTES) {
        throw new Error(`ComfyUI artifact ${art.filename} exceeds maximum allowed 250 MB size`);
      }

      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error(`ComfyUI artifact ${art.filename} exceeds maximum allowed 250 MB size`);
      }

      const safeBase = path.basename(art.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
      const ext = path.extname(safeBase) || '.png';
      const stem = path.basename(safeBase, ext);
      let destPath = path.join(outDirAbs, safeBase);
      let counter = 1;
      while (fs.existsSync(destPath)) {
        destPath = path.join(outDirAbs, `${stem}_${counter}${ext}`);
        counter++;
      }

      const realDest = realpathOfTarget(destPath);
      if (!realDest.startsWith(realOutDir + path.sep) && realDest !== realOutDir) {
        throw new Error(`Refused write outside output directory: ${destPath}`);
      }
      if (!isPathAllowed(destPath, { cwd: workspaceRoot }, 'write')) {
        throw new Error(`Refused write outside workspace: ${destPath}`);
      }

      fs.writeFileSync(destPath, Buffer.from(arrayBuf));
      const { mediaType, mimeType } = classifyOutputMedia(destPath);
      saved.push({
        filePath: destPath,
        relativePath: path.relative(workspaceRoot, destPath).replace(/\\/g, '/'),
        filename: path.basename(destPath),
        mediaType,
        mimeType,
        sizeBytes: arrayBuf.byteLength,
      });
    }

    return saved;
  }
}

export const comfyUIClient = new ComfyUIClient();
