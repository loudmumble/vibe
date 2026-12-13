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

const DEFAULT_FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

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

function runExecFile(
  bin: string,
  args: string[],
  timeoutMs = DEFAULT_FFMPEG_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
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
  const resolved = path.resolve(workspaceRoot, rawPath.trim());
  if (!isPathAllowed(resolved, { cwd: workspaceRoot }, 'read') || !isWithinCanonicalWorkspace(resolved, workspaceRoot)) {
    throw new Error(`Input path is outside authorized workspace: ${rawPath}`);
  }
  const real = realpathOfTarget(resolved);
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
  const resolved = path.resolve(workspaceRoot, rawPath.trim());
  if (!isPathAllowed(resolved, { cwd: workspaceRoot }, 'write') || !isWithinCanonicalWorkspace(resolved, workspaceRoot)) {
    throw new Error(`Output path is outside authorized workspace: ${rawPath}`);
  }
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true });
  const realParent = realpathOfTarget(parentDir);
  if (!isPathAllowed(realParent, { cwd: workspaceRoot }, 'write') || !isWithinCanonicalWorkspace(realParent, workspaceRoot)) {
    throw new Error(`Output parent directory resolves outside authorized workspace: ${rawPath}`);
  }
  return path.join(realParent, path.basename(resolved));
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

export async function probeMedia(inputPath: string, workspaceRoot: string): Promise<MediaProbeInfo> {
  const safeInput = assertWorkspaceInput(inputPath, workspaceRoot);
  const stat = fs.statSync(safeInput);
  try {
    const { stdout } = await runExecFile(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', safeInput],
      15_000,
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

async function runTrackedFfmpeg(
  label: string,
  args: string[],
  externalSignal?: AbortSignal,
): Promise<void> {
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
    await runExecFile('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], DEFAULT_FFMPEG_TIMEOUT_MS, ctrl.signal);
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
): Promise<{ outputPath: string; sizeBytes: number }> {
  if (typeof timestampSec !== 'number' || !Number.isFinite(timestampSec) || timestampSec < 0) {
    throw new Error('timestampSec must be a non-negative finite number');
  }
  const safeIn = assertWorkspaceInput(inputPath, workspaceRoot);
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);
  await runTrackedFfmpeg(
    `Extract frame (${path.basename(safeIn)})`,
    ['-ss', timestampSec.toFixed(3), '-i', safeIn, '-frames:v', '1', '-q:v', '2', safeOut],
    signal,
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
): Promise<{ outputPath: string; sizeBytes: number }> {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    throw new Error('Trim range requires 0 <= startSec < endSec');
  }
  const safeIn = assertWorkspaceInput(inputPath, workspaceRoot);
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);
  const duration = (endSec - startSec).toFixed(3);
  const args = reencode
    ? ['-ss', startSec.toFixed(3), '-i', safeIn, '-t', duration, '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-c:a', 'aac', '-movflags', '+faststart', safeOut]
    : ['-ss', startSec.toFixed(3), '-i', safeIn, '-t', duration, '-c', 'copy', safeOut];

  await runTrackedFfmpeg(`Trim video (${path.basename(safeIn)})`, args, signal);
  return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
}

export async function concatVideos(
  inputPaths: string[],
  outputPath: string,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<{ outputPath: string; sizeBytes: number }> {
  if (!Array.isArray(inputPaths) || inputPaths.length < 2) {
    throw new Error('concatVideos requires at least 2 input video files');
  }
  if (inputPaths.length > 50) {
    throw new Error('concatVideos supports at most 50 clips per merge');
  }
  const safeInputs = inputPaths.map((p) => assertWorkspaceInput(p, workspaceRoot));
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);

  const listFile = path.join(os.tmpdir(), `vibe-concat-${process.pid}-${crypto.randomBytes(6).toString('hex')}.txt`);
  const manifest = safeInputs
    .map((p) => `file '${p.replace(/'/g, `'\\''`)}'`)
    .join('\n');
  fs.writeFileSync(listFile, manifest, { encoding: 'utf8', mode: 0o600 });

  try {
    await runTrackedFfmpeg(
      `Concatenate ${safeInputs.length} clips`,
      ['-f', 'concat', '-safe', '0', '-i', listFile, '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-c:a', 'aac', '-movflags', '+faststart', safeOut],
      signal,
    );
    return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
  } finally {
    try {
      fs.unlinkSync(listFile);
    } catch {
      // ignore cleanup error
    }
  }
}

export async function transformVideo(
  inputPath: string,
  opts: VideoTransformOptions,
  outputPath: string,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<{ outputPath: string; sizeBytes: number }> {
  const safeIn = assertWorkspaceInput(inputPath, workspaceRoot);
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);
  const safeAudio = opts.audioPath ? assertWorkspaceInput(opts.audioPath, workspaceRoot) : undefined;

  const args: string[] = [];
  if (opts.startSec !== undefined) {
    if (!Number.isFinite(opts.startSec) || opts.startSec < 0) throw new Error('startSec must be >= 0');
    args.push('-ss', opts.startSec.toFixed(3));
  }
  args.push('-i', safeIn);
  if (safeAudio) {
    args.push('-i', safeAudio);
  }
  if (opts.endSec !== undefined) {
    const start = opts.startSec ?? 0;
    if (!Number.isFinite(opts.endSec) || opts.endSec <= start) throw new Error('endSec must be > startSec');
    args.push('-t', (opts.endSec - start).toFixed(3));
  }

  const vf: string[] = [];
  if (opts.speed !== undefined && opts.speed !== 1) {
    if (!Number.isFinite(opts.speed) || opts.speed < 0.25 || opts.speed > 4.0) {
      throw new Error('speed must be between 0.25 and 4.0');
    }
    vf.push(`setpts=${(1 / opts.speed).toFixed(4)}*PTS`);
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

  const format = opts.format ?? 'mp4';
  if (format === 'gif') {
    const gifFilter = [...vf, 'split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse'].join(',');
    args.push('-vf', gifFilter, '-loop', '0', safeOut);
  } else if (format === 'webm') {
    if (vf.length > 0) args.push('-vf', vf.join(','));
    if (opts.muteAudio) args.push('-an');
    else if (safeAudio) args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
    args.push('-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', safeOut);
  } else {
    if (vf.length > 0) args.push('-vf', vf.join(','));
    if (opts.muteAudio) args.push('-an');
    else if (safeAudio) args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest', '-c:a', 'aac');
    else args.push('-c:a', 'aac');
    args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', safeOut);
  }

  await runTrackedFfmpeg(`Export ${format.toUpperCase()} (${path.basename(safeIn)})`, args, signal);
  return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
}

export async function editImageBasic(
  inputPath: string,
  opts: ImageBasicEditOptions,
  outputPath: string,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<{ outputPath: string; sizeBytes: number }> {
  const safeIn = assertWorkspaceInput(inputPath, workspaceRoot);
  const safeOut = assertWorkspaceOutput(outputPath, workspaceRoot);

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

  const args = ['-i', safeIn];
  if (vf.length > 0) args.push('-vf', vf.join(','));
  if (opts.format === 'jpg' || opts.format === 'webp') {
    const q = Math.max(1, Math.min(100, Math.round(opts.quality ?? 90)));
    args.push('-q:v', String(opts.format === 'webp' ? q : Math.max(2, Math.round((100 - q) / 3) + 2)));
  }
  args.push('-frames:v', '1', safeOut);

  await runTrackedFfmpeg(`Edit image (${path.basename(safeIn)})`, args, signal);
  return { outputPath: safeOut, sizeBytes: fs.statSync(safeOut).size };
}
