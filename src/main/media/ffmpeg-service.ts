/**
 * ffmpeg-service.ts — Deterministic, zero-shell video & image editing powered by
 * system `ffmpeg` and `ffprobe`.
 *
 * Security guarantees:
 *  - Always uses `execFile` (never shell interpolation).
 *  - Every input and output path is canonicalized and validated against `path-jail.ts`
 *    (`isPathAllowed`) inside the active workspace.
 *  - Numeric parameters (timestamps, dimensions, fps, speed, rotation) are strictly
 *    validated and clamped before building argument arrays.
 *  - Registers active encode/transform jobs with `backgroundActivityRegistry` so the
 *    user has live visibility and Stop control.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backgroundActivityRegistry } from '../orchestrator/background-activity';
import { isPathAllowed, realpathOfTarget } from '../orchestrator/tools/path-jail';
import { canUnifiedRunnerEnforceOffline, runUnifiedCommand } from '../sandbox/unified-bash-runner';

const DEFAULT_FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

export interface FfmpegAuditContext {
  toolId?: string;
  sessionId?: string;
  agentId?: string;
}

export interface FfmpegAvailability {
  ffmpeg: boolean;
  ffprobe: boolean;
  ffmpegVersion?: string;
}

export interface MediaProbeInfo {
  filePath: string;
  sizeBytes: number;
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  videoCodec?: string;
  audioCodec?: string;
  formatName?: string;
}

export interface VideoTransformOptions {
  startSec?: number;
  endSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  speed?: number;
  muteAudio?: boolean;
  audioPath?: string;
  format?: 'mp4' | 'webm' | 'gif';
}

export interface ImageBasicEditOptions {
  width?: number;
  height?: number;
  rotateDeg?: 0 | 90 | 180 | 270;
  flipH?: boolean;
  flipV?: boolean;
  format?: 'png' | 'webp' | 'jpg';
  quality?: number;
}

async function runExecFile(
  bin: string,
  args: string[],
  timeoutMs = DEFAULT_FFMPEG_TIMEOUT_MS,
  signal?: AbortSignal,
  unified?: { cwd: string; audit?: FfmpegAuditContext },
): Promise<{ stdout: string; stderr: string }> {
  if (unified) {
    const canonicalCwd = realpathOfTarget(path.resolve(unified.cwd));
    const enforceOffline = canUnifiedRunnerEnforceOffline({ preferHostToolchain: true });
    const res = await runUnifiedCommand(bin, args, {
      toolId: unified.audit?.toolId ?? `media_${bin}`,
      cwd: canonicalCwd,
      sessionId: unified.audit?.sessionId,
      agentId: unified.audit?.agentId,
      ...(enforceOffline ? { allowNetwork: false } : {}),
      timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      signal,
    });
    if (res.aborted) {
      throw new Error(`${bin} aborted`);
    }
    if (res.timedOut) {
      throw new Error(`${bin} timed out after ${timeoutMs}ms`);
    }
    if (res.error || res.exitCode !== 0) {
      const msg = res.stderr.trim() || res.error?.message || `exit code ${String(res.exitCode)}`;
      throw new Error(`${bin} failed: ${msg.slice(0, 600)}`);
    }
    return { stdout: res.stdout, stderr: res.stderr };
  }

  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, signal },
      (err, stdout, stderr) => {
        if (err) {
          const msg = stderr?.trim() || err.message;
          reject(new Error(`${bin} failed: ${msg.slice(0, 600)}`));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    child.on('error', (e) => reject(e));
  });
}

function isWithinCanonicalWorkspace(realTarget: string, workspaceRoot: string): boolean {
  const realRoot = realpathOfTarget(path.resolve(workspaceRoot));
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  return realTarget === realRoot || realTarget.startsWith(prefix);
}

function assertWorkspaceInput(rawPath: string, workspaceRoot: string): string {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Input media path is required');
  }
  if (/[\r\n\0]/.test(rawPath)) {
    throw new Error('Input media path cannot contain control characters or newlines');
  }
  const resolved = path.resolve(workspaceRoot, rawPath.trim());
  if (!isPathAllowed(resolved, { cwd: workspaceRoot }, 'read') || !isWithinCanonicalWorkspace(resolved, workspaceRoot)) {
    throw new Error(`Input path is outside authorized workspace: ${rawPath}`);
  }
  const real = realpathOfTarget(resolved);
  if (/[\r\n\0]/.test(real)) {
    throw new Error('Resolved input media path cannot contain control characters or newlines');
  }
  if (!isPathAllowed(real, { cwd: workspaceRoot }, 'read') || !isWithinCanonicalWorkspace(real, workspaceRoot)) {
    throw new Error(`Resolved symlink target is outside authorized workspace: ${rawPath}`);
  }
  if (!fs.existsSync(real) || !fs.statSync(real).isFile()) {
    throw new Error(`Input file does not exist: ${rawPath}`);
  }
  return real;
}

function assertWorkspaceOutput(rawPath: string, workspaceRoot: string): string {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Output media path is required');
  }
  if (/[\r\n\0]/.test(rawPath)) {
    throw new Error('Output media path cannot contain control characters or newlines');
  }
  const resolved = path.resolve(workspaceRoot, rawPath.trim());
  if (!isPathAllowed(resolved, { cwd: workspaceRoot }, 'write') || !isWithinCanonicalWorkspace(resolved, workspaceRoot)) {
    throw new Error(`Output path is outside authorized workspace: ${rawPath}`);
  }
  const parentDir = path.dirname(resolved);
  const preRealParent = realpathOfTarget(parentDir);
  if (!isPathAllowed(preRealParent, { cwd: workspaceRoot }, 'write') || !isWithinCanonicalWorkspace(preRealParent, workspaceRoot)) {
    throw new Error(`Output parent directory resolves outside authorized workspace: ${rawPath}`);
  }
  fs.mkdirSync(parentDir, { recursive: true });
  const realParent = realpathOfTarget(parentDir);
  if (!isPathAllowed(realParent, { cwd: workspaceRoot }, 'write') || !isWithinCanonicalWorkspace(realParent, workspaceRoot)) {
    throw new Error(`Output parent directory resolves outside authorized workspace: ${rawPath}`);
  }
  const finalTarget = path.join(realParent, path.basename(resolved));
  // Validate the canonical leaf target as well (not just the containing directory) so
  // an existing symlink leaf pointing outside the workspace can never be overwritten.
  try {
    const lst = fs.lstatSync(finalTarget);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Refused to overwrite symlink or non-regular file: ${rawPath}`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  const realFinal = realpathOfTarget(finalTarget);
  if (!isPathAllowed(realFinal, { cwd: workspaceRoot }, 'write') || !isWithinCanonicalWorkspace(realFinal, workspaceRoot)) {
    throw new Error(`Output target resolves outside authorized workspace: ${rawPath}`);
  }
  return finalTarget;
}

/**
 * Chain FFmpeg `atempo` filters (each stage supports [0.5, 2.0]) so arbitrary speeds
 * in [0.25, 4.0] stay in sync with video `setpts`.
 */
export function buildAtempoChain(speed: number): string {
  const filters: string[] = [];
  let remaining = speed;
  while (remaining > 2.0) {
    filters.push('atempo=2.0');
    remaining /= 2.0;
  }
  while (remaining < 0.5) {
    filters.push('atempo=0.5');
    remaining /= 0.5;
  }
  filters.push(`atempo=${remaining.toFixed(4)}`);
  return filters.join(',');
}

export async function checkFfmpegAvailability(): Promise<FfmpegAvailability> {
  const [ffRes, fpRes] = await Promise.all([
    runExecFile('ffmpeg', ['-version'], 5_000).then((r) => ({ ok: true, out: r.stdout })).catch(() => ({ ok: false, out: '' })),
    runExecFile('ffprobe', ['-version'], 5_000).then(() => true).catch(() => false),
  ]);
  const firstLine = ffRes.out.split('\n')[0]?.trim();
  return {
    ffmpeg: ffRes.ok,
    ffprobe: fpRes,
    ...(firstLine ? { ffmpegVersion: firstLine } : {}),
  };
}

export async function probeMedia(
  inputPath: string,
  workspaceRoot: string,
  audit?: FfmpegAuditContext,
): Promise<MediaProbeInfo> {
  const safeInput = assertWorkspaceInput(inputPath, workspaceRoot);
  const stat = fs.statSync(safeInput);
  try {
    const { stdout } = await runExecFile(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', safeInput],
      15_000,
      undefined,
      { cwd: workspaceRoot, audit: { ...audit, toolId: audit?.toolId ?? 'media_probe' } },
    );
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string; format_name?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        r_frame_rate?: string;
      }>;
    };
    const vStream = parsed.streams?.find((s) => s.codec_type === 'video');
    const aStream = parsed.streams?.find((s) => s.codec_type === 'audio');
    let fps: number | undefined;
    if (vStream?.r_frame_rate && vStream.r_frame_rate.includes('/')) {
      const [num, den] = vStream.r_frame_rate.split('/').map(Number);
      if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
        fps = Math.round((num / den) * 100) / 100;
      }
    }
    const duration = parsed.format?.duration ? Number(parsed.format.duration) : undefined;
    return {
      filePath: safeInput,
      sizeBytes: stat.size,
      ...(duration !== undefined && Number.isFinite(duration) ? { durationSec: Math.round(duration * 1000) / 1000 } : {}),
      ...(vStream?.width ? { width: vStream.width } : {}),
      ...(vStream?.height ? { height: vStream.height } : {}),
      ...(fps ? { fps } : {}),
      ...(vStream?.codec_name ? { videoCodec: vStream.codec_name } : {}),
      ...(aStream?.codec_name ? { audioCodec: aStream.codec_name } : {}),
      ...(parsed.format?.format_name ? { formatName: parsed.format.format_name } : {}),
    };
  } catch {
    return { filePath: safeInput, sizeBytes: stat.size };
  }
}

/**
 * Run FFmpeg writing into a sibling temporary file with the destination's exact extension,
 * then atomically replace `finalOutputPath` only after FFmpeg exits cleanly.
 */
async function runTrackedFfmpegToOutput(
  label: string,
  buildArgs: (tempOutputPath: string) => string[],
  finalOutputPath: string,
  workspaceRoot: string,
  externalSignal?: AbortSignal,
  audit?: FfmpegAuditContext,
): Promise<void> {
  const ext = path.extname(finalOutputPath);
  const tmpOut = path.join(
    path.dirname(finalOutputPath),
    `.vibe_ff_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`,
  );
  const jobId = `ffmpeg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const unregister = backgroundActivityRegistry.register({
    id: jobId,
    kind: 'media-generation',
    label,
    detail: 'Running FFmpeg…',
    cancel: () => ctrl.abort(),
  });
  try {
    await runExecFile(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-y', ...buildArgs(tmpOut)],
      DEFAULT_FFMPEG_TIMEOUT_MS,
      ctrl.signal,
      { cwd: workspaceRoot, audit: { ...audit, toolId: audit?.toolId ?? 'media_edit_video' } },
    );
    fs.renameSync(tmpOut, finalOutputPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  } finally {
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
    unregister();
  }
}

export async function extractVideoFrame(
  inputPath: string,
  timestampSec: number,
  outputPath: string,
  workspaceRoot: string,
  signal?: AbortSignal,
  audit?: FfmpegAuditContext,
): Promise<{ outputPath: string; sizeBytes: number }> {
  if (typeof timestampSec !== 'number' || !Number.isFinite(timestampSec) || timestampSec < 0) {
    throw new Error('timestampSec must be a non-negative finite number');
  }
  const safeIn = assertWorkspaceInput(inputPath, workspaceRoot);
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);
  await runTrackedFfmpegToOutput(
    `Extract frame (${path.basename(safeIn)})`,
    (tmpOut) => ['-ss', timestampSec.toFixed(3), '-i', safeIn, '-frames:v', '1', '-q:v', '2', tmpOut],
    safeOut,
    workspaceRoot,
    signal,
    audit,
  );
  return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
}

export async function trimVideo(
  inputPath: string,
  startSec: number,
  endSec: number,
  outputPath: string,
  workspaceRoot: string,
  reencode = true,
  signal?: AbortSignal,
  audit?: FfmpegAuditContext,
): Promise<{ outputPath: string; sizeBytes: number }> {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    throw new Error('Trim range requires 0 <= startSec < endSec');
  }
  const safeIn = assertWorkspaceInput(inputPath, workspaceRoot);
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);
  const duration = (endSec - startSec).toFixed(3);
  const outExt = path.extname(safeOut).toLowerCase();

  if (reencode && !['.mp4', '.webm', '.mov', '.mkv'].includes(outExt)) {
    throw new Error(`Unsupported re-encoded trim output extension "${outExt || '(none)'}"; use .mp4, .webm, .mov, or .mkv`);
  }

  await runTrackedFfmpegToOutput(
    `Trim video (${path.basename(safeIn)})`,
    (tmpOut) => {
      if (!reencode) {
        return ['-ss', startSec.toFixed(3), '-i', safeIn, '-t', duration, '-c', 'copy', tmpOut];
      }
      if (outExt === '.webm') {
        return [
          '-ss', startSec.toFixed(3), '-i', safeIn, '-t', duration,
          '-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-c:a', 'libopus',
          tmpOut,
        ];
      }
      return [
        '-ss', startSec.toFixed(3), '-i', safeIn, '-t', duration,
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-c:a', 'aac', '-movflags', '+faststart',
        tmpOut,
      ];
    },
    safeOut,
    workspaceRoot,
    signal,
    audit,
  );
  return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
}

export async function concatVideos(
  inputPaths: string[],
  outputPath: string,
  workspaceRoot: string,
  signal?: AbortSignal,
  audit?: FfmpegAuditContext,
): Promise<{ outputPath: string; sizeBytes: number }> {
  if (!Array.isArray(inputPaths) || inputPaths.length < 2) {
    throw new Error('concatVideos requires at least 2 input video files');
  }
  if (inputPaths.length > 50) {
    throw new Error('concatVideos supports at most 50 clips per merge');
  }
  const safeInputs = inputPaths.map((p) => assertWorkspaceInput(p, workspaceRoot));
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);
  const outExt = path.extname(safeOut).toLowerCase();
  if (!['.mp4', '.webm', '.mov', '.mkv'].includes(outExt)) {
    throw new Error(`Unsupported concat output extension "${outExt || '(none)'}"; use .mp4, .webm, .mov, or .mkv`);
  }

  // Probe inputs so we normalize heterogeneous resolutions/codecs/audio cleanly via
  // FFmpeg's concat filter (avoiding concat-demuxer manifest parsing completely).
  const probes = await Promise.all(safeInputs.map((p) => probeMedia(p, workspaceRoot, audit)));
  const firstVideo = probes.find((p) => p.width && p.height);
  const targetW = firstVideo?.width ? Math.max(16, Math.min(4096, Math.round(firstVideo.width / 2) * 2)) : 1280;
  const targetH = firstVideo?.height ? Math.max(16, Math.min(4096, Math.round(firstVideo.height / 2) * 2)) : 720;
  const targetFps = firstVideo?.fps && firstVideo.fps >= 1 && firstVideo.fps <= 120 ? Math.round(firstVideo.fps) : 30;
  const anyAudio = probes.some((p) => Boolean(p.audioCodec));

  const filterParts: string[] = [];
  const concatInputs: string[] = [];
  for (let i = 0; i < safeInputs.length; i++) {
    filterParts.push(
      `[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${targetFps},format=yuv420p[v${i}]`,
    );
    if (anyAudio) {
      if (probes[i]?.audioCodec) {
        filterParts.push(`[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${i}]`);
      } else {
        const dur = Math.max(0.1, probes[i]?.durationSec ?? 1);
        filterParts.push(`anullsrc=r=48000:cl=stereo:d=${dur.toFixed(3)}[a${i}]`);
      }
      concatInputs.push(`[v${i}][a${i}]`);
    } else {
      concatInputs.push(`[v${i}]`);
    }
  }
  filterParts.push(
    anyAudio
      ? `${concatInputs.join('')}concat=n=${safeInputs.length}:v=1:a=1[vout][aout]`
      : `${concatInputs.join('')}concat=n=${safeInputs.length}:v=1:a=0[vout]`,
  );

  await runTrackedFfmpegToOutput(
    `Concatenate ${safeInputs.length} clips`,
    (tmpOut) => {
      const args: string[] = [];
      for (const inp of safeInputs) {
        args.push('-i', inp);
      }
      args.push('-filter_complex', filterParts.join(';'), '-map', '[vout]');
      if (anyAudio) args.push('-map', '[aout]');
      if (outExt === '.webm') {
        args.push('-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0');
        if (anyAudio) args.push('-c:a', 'libopus');
      } else {
        args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
        if (anyAudio) args.push('-c:a', 'aac');
      }
      args.push(tmpOut);
      return args;
    },
    safeOut,
    workspaceRoot,
    signal,
    audit,
  );
  return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
}

export async function transformVideo(
  inputPath: string,
  opts: VideoTransformOptions,
  outputPath: string,
  workspaceRoot: string,
  signal?: AbortSignal,
  audit?: FfmpegAuditContext,
): Promise<{ outputPath: string; sizeBytes: number }> {
  const safeIn = assertWorkspaceInput(inputPath, workspaceRoot);
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);
  const safeAudio = opts.audioPath ? assertWorkspaceInput(opts.audioPath, workspaceRoot) : undefined;

  const outExt = path.extname(safeOut).toLowerCase().replace(/^\./, '');
  const format = opts.format ?? (outExt === 'webm' || outExt === 'gif' || outExt === 'mp4' ? outExt : 'mp4');
  if (outExt && outExt !== format) {
    throw new Error(`Video output extension ".${outExt}" does not match requested format "${format}"`);
  }

  const baseArgs: string[] = [];
  if (opts.startSec !== undefined) {
    if (!Number.isFinite(opts.startSec) || opts.startSec < 0) throw new Error('startSec must be >= 0');
    baseArgs.push('-ss', opts.startSec.toFixed(3));
  }
  baseArgs.push('-i', safeIn);
  if (safeAudio) {
    baseArgs.push('-i', safeAudio);
  }
  if (opts.endSec !== undefined) {
    const start = opts.startSec ?? 0;
    if (!Number.isFinite(opts.endSec) || opts.endSec <= start) throw new Error('endSec must be > startSec');
    baseArgs.push('-t', (opts.endSec - start).toFixed(3));
  }

  const vf: string[] = [];
  let afFilter: string | null = null;
  if (opts.speed !== undefined && opts.speed !== 1) {
    if (!Number.isFinite(opts.speed) || opts.speed < 0.25 || opts.speed > 4.0) {
      throw new Error('speed must be between 0.25 and 4.0');
    }
    vf.push(`setpts=${(1 / opts.speed).toFixed(4)}*PTS`);
    if (!opts.muteAudio && format !== 'gif') {
      afFilter = buildAtempoChain(opts.speed);
    }
  }
  if (opts.fps !== undefined) {
    if (!Number.isFinite(opts.fps) || opts.fps < 1 || opts.fps > 120) {
      throw new Error('fps must be between 1 and 120');
    }
    vf.push(`fps=${Math.round(opts.fps)}`);
  }
  if (opts.width || opts.height) {
    const w = opts.width ? Math.max(16, Math.min(4096, Math.round(opts.width / 2) * 2)) : -2;
    const h = opts.height ? Math.max(16, Math.min(4096, Math.round(opts.height / 2) * 2)) : -2;
    vf.push(`scale=${w}:${h}:flags=lanczos`);
  }

  await runTrackedFfmpegToOutput(
    `Export ${format.toUpperCase()} (${path.basename(safeIn)})`,
    (tmpOut) => {
      const args = [...baseArgs];
      if (format === 'gif') {
        const gifFilter = [...vf, 'split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse'].join(',');
        args.push('-vf', gifFilter, '-loop', '0', tmpOut);
      } else if (format === 'webm') {
        if (vf.length > 0) args.push('-vf', vf.join(','));
        if (opts.muteAudio) {
          args.push('-an');
        } else {
          if (safeAudio) args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
          if (afFilter) args.push('-af', afFilter);
          args.push('-c:a', 'libopus');
        }
        args.push('-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', tmpOut);
      } else {
        if (vf.length > 0) args.push('-vf', vf.join(','));
        if (opts.muteAudio) {
          args.push('-an');
        } else {
          if (safeAudio) args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
          if (afFilter) args.push('-af', afFilter);
          args.push('-c:a', 'aac');
        }
        args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmpOut);
      }
      return args;
    },
    safeOut,
    workspaceRoot,
    signal,
    audit,
  );
  return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
}

export async function editImageBasic(
  inputPath: string,
  opts: ImageBasicEditOptions,
  outputPath: string,
  workspaceRoot: string,
  signal?: AbortSignal,
  audit?: FfmpegAuditContext,
): Promise<{ outputPath: string; sizeBytes: number }> {
  const safeIn = assertWorkspaceInput(inputPath, workspaceRoot);
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);

  const rawExt = path.extname(safeOut).toLowerCase().replace(/^\./, '');
  const normalizedExt = rawExt === 'jpeg' ? 'jpg' : rawExt;
  const effectiveFormat = opts.format ?? (normalizedExt === 'png' || normalizedExt === 'webp' || normalizedExt === 'jpg' ? normalizedExt : 'png');
  if (normalizedExt && normalizedExt !== effectiveFormat) {
    throw new Error(`Image output extension ".${rawExt}" does not match requested format "${effectiveFormat}"`);
  }

  const vf: string[] = [];
  if (opts.rotateDeg === 90) vf.push('transpose=1');
  else if (opts.rotateDeg === 180) vf.push('transpose=1,transpose=1');
  else if (opts.rotateDeg === 270) vf.push('transpose=2');
  if (opts.flipH) vf.push('hflip');
  if (opts.flipV) vf.push('vflip');
  if (opts.width || opts.height) {
    const w = opts.width ? Math.max(16, Math.min(8192, Math.round(opts.width))) : -1;
    const h = opts.height ? Math.max(16, Math.min(8192, Math.round(opts.height))) : -1;
    vf.push(`scale=${w}:${h}:flags=lanczos`);
  }

  await runTrackedFfmpegToOutput(
    `Edit image (${path.basename(safeIn)})`,
    (tmpOut) => {
      const args = ['-i', safeIn];
      if (vf.length > 0) args.push('-vf', vf.join(','));
      if (effectiveFormat === 'jpg' || effectiveFormat === 'webp') {
        const q = Math.max(1, Math.min(100, Math.round(opts.quality ?? 90)));
        args.push('-q:v', String(effectiveFormat === 'webp' ? q : Math.max(2, Math.round((100 - q) / 3) + 2)));
      }
      args.push('-frames:v', '1', tmpOut);
      return args;
    },
    safeOut,
    workspaceRoot,
    signal,
    audit,
  );
  return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
}
