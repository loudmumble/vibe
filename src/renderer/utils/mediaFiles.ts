/**
 * mediaFiles.ts — Shared image/video file-extension helpers for the Desktop renderer.
 */

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv']);

export function getFileExtension(filePath?: string | null): string {
  if (!filePath) return '';
  const dot = filePath.lastIndexOf('.');
  if (dot < 0 || dot === filePath.length - 1) return '';
  return filePath.slice(dot + 1).toLowerCase();
}

export function isImageFilePath(filePath?: string | null): boolean {
  return IMAGE_EXTS.has(getFileExtension(filePath));
}

export function isVideoFilePath(filePath?: string | null): boolean {
  return VIDEO_EXTS.has(getFileExtension(filePath));
}

export function isMediaFilePath(filePath?: string | null): boolean {
  const ext = getFileExtension(filePath);
  return IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext);
}

export function formatMediaBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
